#!/usr/bin/env python3
"""
Auto-refresh Cloudflare KV dynamic hot-standby pool (key: SSTP_POOL)
from public voluntary VPN Gate MS-SSTP gateways.

Key advantages:
  1. Uses ONLY public voluntary VPN Gate gateways (never scans unauthorized IPs).
  2. Filters out obvious datacenter/cloud keywords and runs real SSTP + PPP + IPv4/TCP handshake.
  3. Writes the verified node list + per-country backup racing map directly to Cloudflare KV
     (key: SSTP_POOL) — NEVER redeploys the Worker script, keeping your subscription URL
     unchanged and avoiding Cloudflare repeated-redeploy abuse flags.

Usage:
  export CLOUDFLARE_API_TOKEN=...
  export CF_ACCOUNT_ID=YOUR_CF_ACCOUNT_ID
  export CF_KV_NAMESPACE_ID=YOUR_KV_NAMESPACE_ID
  python3 scripts/refresh_kv_pool.py --max-per-country 6 --dry-run
  python3 scripts/refresh_kv_pool.py --max-per-country 6
"""

import argparse
import base64
import concurrent.futures
import csv
import datetime
import io
import json
import os
import re
import socket
import ssl
import struct
import sys
import time
import urllib.request
import uuid

VPNGATE_CSV_URL = "https://www.vpngate.net/api/iphone/"
VPNGATE_HTML_URL = "https://www.vpngate.net/en/"
SSTP_URI = "/sra_{BA195980-CD49-458b-9E23-C84EE0ADCD75}/"

IDC_BLOCK_KEYWORDS = (
    "amazon", "aws", "google", "cloud", "digitalocean", "linode", "vultr",
    "ovh", "hetzner", "alibaba", "tencent", "oracle", "azure", "choopa",
    "datacamp", "m247", "leaseweb", "contabo", "scaleway", "hosting",
    "datacenter", "server", "vps", "university", "college", "edu", "academic"
)

DEFAULT_ENTRIES = [
    "104.17.122.29:443",
    "172.66.44.98:2083",
    "104.17.185.68:443",
    "104.17.162.3:443",
    "104.16.151.5:443",
    "104.17.48.235:443",
    "162.159.140.116:2083",
    "162.159.128.253:2053",
]


def is_likely_datacenter(org: str) -> bool:
    low = (org or "").lower()
    return any(k in low for k in IDC_BLOCK_KEYWORDS)


def fetch_candidates(timeout: int = 15):
    """Fetch public VPN Gate MS-SSTP gateways from official CSV & HTML index."""
    candidates = {}
    req = urllib.request.Request(VPNGATE_CSV_URL, headers={"User-Agent": "Mozilla/5.0"})
    try:
        raw = urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8", "ignore")
        lines = [ln for ln in raw.splitlines() if ln and not ln.startswith("*")]
        if lines and lines[0].startswith("#"):
            lines[0] = lines[0][1:]
        reader = csv.DictReader(io.StringIO("\n".join(lines)))
        for row in reader:
            host = (row.get("HostName") or "").strip()
            ip = (row.get("IP") or "").strip()
            cc = (row.get("CountryShort") or "").strip().upper()
            country = (row.get("CountryLong") or cc).strip()
            operator = (row.get("Operator") or "").strip()
            b64_ovpn = (row.get("OpenVPN_ConfigData_Base64") or "").strip()
            if not host or not cc or is_likely_datacenter(operator):
                continue
            fqdn = host if host.endswith(".opengw.net") else f"{host}.opengw.net"
            port = 443
            if b64_ovpn:
                try:
                    ovpn = base64.b64decode(b64_ovpn).decode("utf-8", "ignore")
                    m = re.search(r"remote\s+\S+\s+(\d+)", ovpn)
                    if m:
                        port = int(m.group(1))
                except Exception:
                    pass
            key = f"{fqdn}:{port}"
            candidates[key] = {
                "host": fqdn, "port": port, "ip": ip, "cc": cc,
                "country": country, "isp": operator or f"{cc} Residential"
            }
    except Exception as e:
        print(f"[warn] CSV fetch failed: {e}", file=sys.stderr)

    try:
        req2 = urllib.request.Request(VPNGATE_HTML_URL, headers={"User-Agent": "Mozilla/5.0"})
        html = urllib.request.urlopen(req2, timeout=timeout).read().decode("utf-8", "ignore")
        for m in re.finditer(r"([a-z0-9-]+\.opengw\.net)(?::(\d+))?", html, re.I):
            fqdn = m.group(1).lower()
            port = int(m.group(2)) if m.group(2) else 443
            key = f"{fqdn}:{port}"
            if key not in candidates:
                candidates[key] = {
                    "host": fqdn, "port": port, "ip": "", "cc": "XX",
                    "country": "Unknown", "isp": "Volunteer Broadband"
                }
    except Exception as e:
        print(f"[warn] HTML fetch failed: {e}", file=sys.stderr)

    return list(candidates.values())


def sstp_data(payload: bytes) -> bytes:
    ln = len(payload) + 6
    return struct.pack("!BBHBB", 0x10, 0x00, ln | 0x8000, 0xFF, 0x03) + payload


def sstp_ctrl(msg_type: int, attrs=None) -> bytes:
    attrs = attrs or []
    body = b"".join(struct.pack("!BBH", 0, aid, 4 + len(val)) + val for aid, val in attrs)
    ln = 8 + len(body)
    return struct.pack("!BBHHH", 0x10, 0x01, ln | 0x8000, msg_type, len(attrs)) + body


def ppp_frame(proto: int, code: int, pid: int, opts=None) -> bytes:
    opts = opts or []
    body = b"".join(struct.pack("!BB", t, 2 + len(v)) + v for t, v in opts)
    return struct.pack("!HBBH", proto, code, pid, 4 + len(body)) + body


def pap_frame(pid: int, user: bytes = b"vpn", pw: bytes = b"vpn") -> bytes:
    body = bytes([len(user)]) + user + bytes([len(pw)]) + pw
    return struct.pack("!HBBH", 0xC023, 1, pid, 4 + len(body)) + body


def probe_sstp_gateway(cand: dict, timeout: float = 5.0):
    """Run real TLS -> SSTP_DUPLEX_POST -> LCP -> PAP -> IPCP handshake."""
    host, port = cand["host"], cand["port"]
    t0 = time.time()
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    raw_sock = None
    sock = None
    try:
        raw_sock = socket.create_connection((host, port), timeout=timeout)
        raw_sock.settimeout(timeout)
        sock = ctx.wrap_socket(raw_sock, server_hostname=host)
        req = (
            f"SSTP_DUPLEX_POST {SSTP_URI} HTTP/1.1\r\n"
            f"Host: {host}\r\n"
            f"Content-Length: 18446744073709551615\r\n"
            f"SSTPCORRELATIONID: {{{uuid.uuid4()}}}\r\n\r\n"
        ).encode()
        init_pkts = (
            req
            + sstp_ctrl(0x0001, [(1, b"\x00\x01")])
            + sstp_data(ppp_frame(0xC021, 1, 1, [(1, b"\x05\xdc")]))
        )
        sock.sendall(init_pkts)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                return None
            buf += chunk
        hdr, buf = buf.split(b"\r\n\r\n", 1)
        if b"200" not in hdr.splitlines()[0]:
            return None

        def read_n(n: int) -> bytes:
            nonlocal buf
            while len(buf) < n:
                chunk = sock.recv(4096)
                if not chunk:
                    raise EOFError()
                buf += chunk
            out, buf = buf[:n], buf[n:]
            return out

        pid = 2
        authed = False
        vip = None
        for _ in range(120):
            hd = read_n(4)
            ctrl = (hd[1] & 1) == 1
            ln = ((hd[2] << 8) | hd[3]) & 0x0FFF
            body = read_n(ln - 4) if ln > 4 else b""
            if ctrl:
                if len(body) >= 2 and struct.unpack("!H", body[:2])[0] == 0x0008:
                    sock.sendall(sstp_ctrl(0x0009))
                continue
            off = 2 if body[:2] == b"\xff\x03" else 0
            if len(body) - off < 6:
                continue
            proto = struct.unpack("!H", body[off:off + 2])[0]
            code = body[off + 2]
            raw_ppp = bytearray(body[off:])
            payload = body[off + 6:]
            if proto == 0xC021:
                if code == 1:
                    raw_ppp[2] = 2
                    if not authed:
                        sock.sendall(sstp_data(bytes(raw_ppp)) + sstp_data(pap_frame(pid)))
                        pid = (pid + 1) & 0xFF
                        authed = True
                    else:
                        sock.sendall(sstp_data(bytes(raw_ppp)))
                elif code == 2 and not authed:
                    sock.sendall(sstp_data(pap_frame(pid)))
                    pid = (pid + 1) & 0xFF
                    authed = True
                elif code == 9:
                    raw_ppp[2] = 10
                    sock.sendall(sstp_data(bytes(raw_ppp)))
            elif proto == 0xC023 and code == 2:
                sock.sendall(sstp_data(ppp_frame(0x8021, 1, pid, [(3, b"\x00\x00\x00\x00")])))
                pid = (pid + 1) & 0xFF
            elif proto == 0x8021:
                if code == 1:
                    raw_ppp[2] = 2
                    sock.sendall(sstp_data(bytes(raw_ppp)))
                elif code in (2, 3):
                    i = 0
                    ip_opt = None
                    while i + 2 <= len(payload):
                        ot, ol = payload[i], payload[i + 1]
                        if ol < 2 or i + ol > len(payload):
                            break
                        if ot == 3 and ol == 6:
                            ip_opt = payload[i + 2:i + 6]
                            break
                        i += ol
                    if ip_opt and code == 3:
                        sock.sendall(sstp_data(ppp_frame(0x8021, 1, pid, [(3, ip_opt)])))
                        pid = (pid + 1) & 0xFF
                    elif ip_opt and code == 2:
                        vip = ".".join(str(b) for b in ip_opt)
                        break
        if not vip:
            return None
        ms = int((time.time() - t0) * 1000)
        out = dict(cand)
        out["vip"] = vip
        out["ms"] = ms
        return out
    except Exception:
        return None
    finally:
        for s in (sock, raw_sock):
            if s:
                try:
                    s.close()
                except Exception:
                    pass


def build_kv_pool(alive: list, max_per_country: int = 6):
    by_cc = {}
    for item in sorted(alive, key=lambda x: x["ms"]):
        cc = item["cc"]
        by_cc.setdefault(cc, [])
        if len(by_cc[cc]) < max_per_country:
            by_cc[cc].append(item)

    nodes = []
    backups = {}
    hc = {}
    ei = 0
    for cc, items in by_cc.items():
        hps = [f"{x['host']}:{x['port']}" for x in items]
        for idx, x in enumerate(items, 1):
            hp = f"{x['host']}:{x['port']}"
            nodes.append({
                "cc": cc,
                "country": x["country"],
                "name": f"{cc}-Residential-{idx}-{x['isp'][:18]}",
                "host": x["host"],
                "port": x["port"],
                "isp": x["isp"],
                "ms": x["ms"],
                "entry": DEFAULT_ENTRIES[ei % len(DEFAULT_ENTRIES)],
            })
            ei += 1
            backups[hp] = [b for b in hps if b != hp]
            hc[hp] = x["country"]

    return {
        "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": "vpngate-ms-sstp-auto-refresh",
        "nodes": nodes,
        "backups": backups,
        "hc": hc,
        "remap": [],
    }


def put_kv_pool(account_id: str, namespace_id: str, token: str, payload: dict):
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/storage/kv/namespaces/{namespace_id}/values/SSTP_POOL"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="PUT",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    ap = argparse.ArgumentParser(description="Refresh SSTP_POOL in Cloudflare KV from VPN Gate")
    ap.add_argument("--countries", default=os.environ.get("TARGET_COUNTRIES", ""), help="Comma-separated ISO2 country filter")
    ap.add_argument("--max-per-country", type=int, default=int(os.environ.get("MAX_PER_COUNTRY", "6")))
    ap.add_argument("--workers", type=int, default=24)
    ap.add_argument("--timeout", type=float, default=5.0)
    ap.add_argument("--out", default="", help="Optional local JSON output path")
    ap.add_argument("--dry-run", action="store_true", help="Probe only, do not write to Cloudflare KV")
    args = ap.parse_args()

    want_cc = {c.strip().upper() for c in args.countries.split(",") if c.strip()}
    cands = fetch_candidates()
    if want_cc:
        cands = [c for c in cands if c["cc"] in want_cc]
    print(f"[info] Fetched {len(cands)} MS-SSTP candidates, probing with {args.workers} threads...")

    alive = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        for res in ex.map(lambda c: probe_sstp_gateway(c, args.timeout), cands):
            if res:
                alive.append(res)

    print(f"[info] Handshake passed: {len(alive)} gateways across {len({x['cc'] for x in alive})} countries")
    if not alive:
        print("[error] No alive MS-SSTP gateways found; KV untouched.", file=sys.stderr)
        sys.exit(1)

    pool = build_kv_pool(alive, args.max_per_country)
    print(f"[info] Built SSTP_POOL with {len(pool['nodes'])} nodes")

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(pool, f, ensure_ascii=False, indent=2)
        print(f"[info] Saved local snapshot to {args.out}")

    if args.dry_run:
        print("[info] --dry-run set, skipping Cloudflare KV upload.")
        return

    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    acct = os.environ.get("CF_ACCOUNT_ID", "").strip()
    ns = os.environ.get("CF_KV_NAMESPACE_ID", "").strip()
    if not (token and acct and ns):
        print("[error] Missing CLOUDFLARE_API_TOKEN / CF_ACCOUNT_ID / CF_KV_NAMESPACE_ID", file=sys.stderr)
        sys.exit(2)

    resp = put_kv_pool(acct, ns, token, pool)
    print(f"[info] Cloudflare KV PUT SSTP_POOL success={resp.get('success')}")
    if not resp.get("success"):
        print(resp, file=sys.stderr)
        sys.exit(3)


if __name__ == "__main__":
    main()
