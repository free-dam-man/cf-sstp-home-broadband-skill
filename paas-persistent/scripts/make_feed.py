#!/usr/bin/env python3
"""Build the combined subscription file served at /feed-<YOUR_FEED_TOKEN>.

Usage:
  python3 scripts/make_feed.py --domain <YOUR_DOMAIN> --uuid <YOUR_UUID> \
      --countries JP,KR,US --out rootfs/etc/app/feed/list.txt [--plain links.txt]

Writes a Base64-encoded list of vless:// links (one per country path /ch/<cc>),
which Shadowrocket / v2rayN / Clash Meta accept as a normal subscription.
Node remarks are labelled by country so the user can pick freely.
"""
import argparse, base64, urllib.parse

ap = argparse.ArgumentParser()
ap.add_argument("--domain", required=True)
ap.add_argument("--uuid", required=True)
ap.add_argument("--countries", required=True)
ap.add_argument("--labels", default="", help="optional CC=Remark pairs, e.g. JP=JP-SoftBank-Home,KR=KR-SKB-Home")
ap.add_argument("--out", required=True)
ap.add_argument("--plain", default="")
a = ap.parse_args()
labels = dict(p.split("=", 1) for p in a.labels.split(",") if "=" in p)
links = []
for cc in [c.strip().upper() for c in a.countries.split(",") if c.strip()]:
    q = urllib.parse.urlencode(dict(encryption="none", security="tls", sni=a.domain, fp="chrome",
                                    type="ws", host=a.domain, path=f"/ch/{cc.lower()}"))
    tag = labels.get(cc, f"{cc}-Home")
    links.append(f"vless://{a.uuid}@{a.domain}:443?{q}#{urllib.parse.quote(tag)}")
plain = "\n".join(links) + "\n"
open(a.out, "w").write(base64.b64encode(plain.encode()).decode())
if a.plain:
    open(a.plain, "w").write(plain)
print(f"{len(links)} link(s) written")
