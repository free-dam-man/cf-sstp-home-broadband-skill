#!/usr/bin/env python3
"""Build per-country seed provider files (seeds/<cc>.yaml) from the public VPN Gate list.

Usage:
  python3 scripts/build_seeds.py --countries JP,KR,US,CA,VN --max-per-country 4 \
      --out paas-persistent/rootfs/etc/app/seeds

What it does:
  1. Downloads https://www.vpngate.net/api/iphone/ (public, voluntary list).
  2. Keeps only the requested countries and only TCP OpenVPN profiles
     (unprobed UDP candidates were observed to break a healthy UDP exit after reload).
  3. TCP-connect probes each candidate and sorts by the listed speed.
  4. Writes seeds/<cc>.yaml as Mihomo `type: openvpn` outbounds.

IMPORTANT: TCP reachability is NOT proof of residential quality. Before delivery,
run every country path end-to-end (verify_countries.py) and check the real exit
country and isResidential. Never silently substitute another country.
"""
import argparse, base64, csv, io, os, socket, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

SRC = "https://www.vpngate.net/api/iphone/"

def fetch(src):
    req = urllib.request.Request(src, headers={"User-Agent": "Mozilla/5.0"})
    text = urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "replace")
    lines = text.splitlines()
    if lines and lines[0].startswith("*"):
        lines = lines[1:]
    out = []
    for r in csv.reader(io.StringIO("\n".join(lines))):
        if len(r) < 15 or r[0].startswith(("#", "*")):
            continue
        try:
            cfg = base64.b64decode(r[14].strip()).decode("utf-8", "replace")
        except Exception:
            continue
        server, port, proto = None, None, None
        for l in cfg.splitlines():
            f = l.split()
            if len(f) >= 3 and f[0] == "remote":
                server, port = f[1], int(f[2])
            if len(f) >= 2 and f[0] == "proto":
                proto = f[1].rstrip("46")
        if not server or not port:
            continue
        try:
            speed = int(r[4].strip())
        except ValueError:
            speed = 0
        out.append(dict(cc=r[6].strip().upper(), server=server, port=port,
                        proto=proto or "udp", speed=speed, cfg=cfg))
    return out

def reachable(c):
    try:
        socket.create_connection((c["server"], c["port"]), timeout=5).close()
        return True
    except OSError:
        return False

def block(cfg, tag):
    a, b = cfg.find(f"<{tag}>"), cfg.find(f"</{tag}>")
    if a < 0 or b < a:
        return ""
    return cfg[a + len(tag) + 2:b].strip()

def render(c, name):
    s = (f"  - name: {name}\n    type: openvpn\n    server: {c['server']}\n"
         f"    port: {c['port']}\n    proto: {c['proto']}\n    cipher: AES-128-CBC\n    auth: SHA1\n")
    for t in ("ca", "cert", "key"):
        s += f"    {t}: |\n" + "".join("      " + l.strip() + "\n" for l in block(c["cfg"], t).splitlines() if l.strip())
    return s

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--countries", required=True, help="comma-separated ISO2 codes the user chose")
    ap.add_argument("--max-per-country", type=int, default=4)
    ap.add_argument("--out", default="rootfs/etc/app/seeds")
    ap.add_argument("--source", default=SRC)
    a = ap.parse_args()
    want = [c.strip().upper() for c in a.countries.split(",") if c.strip()]
    cands = fetch(a.source)
    os.makedirs(a.out, exist_ok=True)
    with open(os.path.join(a.out, "countries.txt"), "w") as f:
        f.write("\n".join(want) + "\n")
    for cc in want:
        pool = [c for c in cands if c["cc"] == cc and c["proto"] == "tcp"]
        with ThreadPoolExecutor(16) as ex:
            ok = [c for c, r in zip(pool, ex.map(reachable, pool)) if r]
        ok.sort(key=lambda c: -c["speed"])
        ok = ok[:a.max_per_country]
        if not ok:
            print(f"{cc}: NO reachable TCP volunteer gateway right now -> not written. Report honestly; do not substitute.")
            continue
        body = "proxies:\n" + "".join(render(c, f"{cc}-S{i+1}-{c['server']}") for i, c in enumerate(ok))
        with open(os.path.join(a.out, cc.lower() + ".yaml"), "w") as f:
            f.write(body)
        print(f"{cc}: wrote {len(ok)} TCP candidate(s) (reachability only; verify residential status end-to-end)")

if __name__ == "__main__":
    sys.exit(main())
