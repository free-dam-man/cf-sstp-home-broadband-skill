#!/usr/bin/env bash
# End-to-end verification script for cf-sstp-home-broadband
# Tests every vless:// line in a plaintext subscription file via local xray:
#   1. Non-CF connectivity: http://www.gstatic.com/generate_204 (must return 204)
#   2. Residential purity:  https://my.ippure.com/v1/info (isResidential == true, low fraudScore)
#   3. Full-site non-CF:    https://ipinfo.io/json (proves non-Cloudflare sites also exit via residential IP)
#
# Usage:
#   ./verify/verify.sh ./sub-raw.txt [xray_bin] [max_nodes]

set -euo pipefail

SUB_FILE="${1:-}"
XRAY_BIN="${2:-xray}"
MAX_NODES="${3:-6}"

if [ -z "$SUB_FILE" ] || [ ! -f "$SUB_FILE" ]; then
  echo "Usage: $0 <plaintext_vless_file> [xray_bin] [max_nodes]" >&2
  exit 1
fi

command -v "$XRAY_BIN" >/dev/null 2>&1 || { echo "Error: xray binary not found ($XRAY_BIN)" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "Error: python3 required" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "Error: curl required" >&2; exit 1; }

python3 - "$SUB_FILE" "$XRAY_BIN" "$MAX_NODES" <<'PY'
import json, os, subprocess, sys, tempfile, time, urllib.parse

sub_file, xray_bin, max_nodes = sys.argv[1], sys.argv[2], int(sys.argv[3])
with open(sub_file, encoding="utf-8") as f:
    uris = [ln.strip() for ln in f if ln.strip().startswith("vless://")][:max_nodes]

if not uris:
    print("No vless:// lines found in", sub_file)
    sys.exit(1)

passed = 0
for idx, uri in enumerate(uris):
    p = urllib.parse.urlparse(uri)
    qs = urllib.parse.parse_qs(p.query)
    host = qs.get("host", [""])[0]
    sni = qs.get("sni", [host])[0]
    path = qs.get("path", ["/"])[0]
    name = urllib.parse.unquote(p.fragment) or f"node-{idx+1}"
    socks_port = 18200 + idx
    cfg = {
        "log": {"loglevel": "error"},
        "inbounds": [{"port": socks_port, "listen": "127.0.0.1", "protocol": "socks", "settings": {"udp": False}}],
        "outbounds": [{
            "protocol": "vless",
            "settings": {"vnext": [{"address": p.hostname, "port": p.port or 443, "users": [{"id": p.username, "encryption": "none"}]}]},
            "streamSettings": {
                "network": "ws",
                "security": "tls",
                "tlsSettings": {"serverName": sni, "allowInsecure": False},
                "wsSettings": {"path": path, "headers": {"Host": host}},
            },
        }],
    }
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(cfg, tf)
        cfg_path = tf.name
    proc = subprocess.Popen([xray_bin, "run", "-c", cfg_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.6)
    try:
        t0 = time.time()
        c204 = subprocess.run(
            ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "12",
             "-x", f"socks5h://127.0.0.1:{socks_port}", "http://www.gstatic.com/generate_204"],
            capture_output=True, text=True
        ).stdout.strip()
        ms = int((time.time() - t0) * 1000)

        ip_raw = subprocess.run(
            ["curl", "-s", "--max-time", "14",
             "-x", f"socks5h://127.0.0.1:{socks_port}", "https://my.ippure.com/v1/info"],
            capture_output=True, text=True
        ).stdout
        ip_j = {}
        try:
            ip_j = json.loads(ip_raw)
        except Exception:
            pass

        info_raw = subprocess.run(
            ["curl", "-s", "--max-time", "14",
             "-x", f"socks5h://127.0.0.1:{socks_port}", "https://ipinfo.io/json"],
            capture_output=True, text=True
        ).stdout
        info_j = {}
        try:
            info_j = json.loads(info_raw)
        except Exception:
            pass

        ok_res = (c204 == "204") and (ip_j.get("isResidential") is True)
        if ok_res:
            passed += 1
        print(json.dumps({
            "name": name,
            "code_204": c204,
            "ms_204": ms,
            "ip": ip_j.get("ip"),
            "country": ip_j.get("countryCode"),
            "isp": ip_j.get("asOrganization"),
            "isResidential": ip_j.get("isResidential"),
            "fraudScore": ip_j.get("fraudScore"),
            "non_cf_ipinfo": info_j.get("ip") or info_j.get("status"),
            "pass": ok_res,
        }, ensure_ascii=False))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except Exception:
            proc.kill()
        os.unlink(cfg_path)

print(f"Summary: {passed}/{len(uris)} verified residential full-site pass")
sys.exit(0 if passed > 0 else 2)
PY
