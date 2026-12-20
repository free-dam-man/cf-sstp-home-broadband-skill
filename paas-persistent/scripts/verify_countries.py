#!/usr/bin/env python3
"""End-to-end verification of every country in the combined subscription.

Usage:
  python3 scripts/verify_countries.py --feed-url https://<YOUR_DOMAIN>/feed-<YOUR_FEED_TOKEN> [--xray xray]

For each link: start a local xray SOCKS client, request gstatic generate_204 twice,
then read https://my.ippure.com/v1/info for exit IP country, isResidential, fraudScore.
Prints one line per country. A node passes only if 204 succeeds, the exit country
matches the remark's country, and isResidential is true. Report mismatches honestly.
"""
import argparse, base64, json, os, subprocess, sys, tempfile, time, urllib.parse

ap = argparse.ArgumentParser()
ap.add_argument("--feed-url", required=True)
ap.add_argument("--xray", default="xray")
a = ap.parse_args()
feed = subprocess.run(["curl", "-s", "-m", "30", a.feed_url], capture_output=True, text=True).stdout
links = [l for l in base64.b64decode(feed).decode().splitlines() if l.strip()]
tmp = tempfile.mkdtemp()
passed = 0
for idx, l in enumerate(links):
    u = urllib.parse.urlparse(l); q = urllib.parse.parse_qs(u.query)
    host, path, tag = u.hostname, q["path"][0], urllib.parse.unquote(u.fragment)
    cc = tag.split("-")[0].upper()
    sp = 18500 + idx
    cfg = {"log": {"loglevel": "warning"},
           "inbounds": [{"listen": "127.0.0.1", "port": sp, "protocol": "socks"}],
           "outbounds": [{"protocol": "vless",
                          "settings": {"vnext": [{"address": host, "port": 443, "users": [{"id": u.username, "encryption": "none"}]}]},
                          "streamSettings": {"network": "ws", "security": "tls", "tlsSettings": {"serverName": host},
                                             "wsSettings": {"path": path, "host": host}}}]}
    fn = os.path.join(tmp, f"{cc}.json"); json.dump(cfg, open(fn, "w"))
    p = subprocess.Popen([a.xray, "run", "-c", fn], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(2)
    def c(url, extra=()):
        return subprocess.run(["curl", "-s", "-m", "30", "-x", f"socks5h://127.0.0.1:{sp}", *extra, url],
                              capture_output=True, text=True).stdout
    w = ("-o", "/dev/null", "-w", "%{http_code} %{time_total}")
    first = c("https://www.gstatic.com/generate_204", w)
    second = c("https://www.gstatic.com/generate_204", w)
    try:
        d = json.loads(c("https://my.ippure.com/v1/info"))
    except Exception:
        d = {}
    p.terminate(); p.wait()
    ok = (first.startswith("204") or second.startswith("204")) and d.get("countryCode") == cc and d.get("isResidential") is True
    passed += ok
    print(f"{cc} {tag} | {first} | {second} | exit_cc={d.get('countryCode')} isp={d.get('asOrganization')} "
          f"residential={d.get('isResidential')} fraud={d.get('fraudScore')} | {'PASS' if ok else 'FAIL'}")
print(f"passed {passed}/{len(links)}")
