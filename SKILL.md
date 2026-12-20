---
name: cf-sstp-home-broadband
description: "One-shot AI Agent deployment skill for a zero-VPS Cloudflare Worker pure-JS MS-SSTP multi-country native residential broadband gateway with Cloudflare KV dynamic hot-standby pool (SSTP_POOL) and automated local xray verification."
---

# Zero-VPS Full-Site Native Residential Gateway (PaaS Persistent 3.0 recommended · CF Worker 2.0)

## Choose the Edition

- **Recommended: Free Container PaaS Persistent Edition** -> follow "Part P" below and `paas-persistent/README.md`.
- CF Worker stateless edition (v2, KV hot-standby) -> follow sections 0-3 further below. Known Mainland China bottleneck: a browser opens ~30-50 concurrent streams per page, each stateless stream redoes the full SSTP handshake, and Workers Free caps CPU at 10ms per request, so real page loads stall even when a single speed test passes.

---

# Part P: Free Container PaaS Persistent Edition (Recommended)

Off-the-shelf Mihomo (userspace OpenVPN outbound) + Caddy (path routing, combined feed, cover page) + periodic refresher, on one free always-on container (>= 512MB RAM). No VPS, no credit card, no `/dev/net/tun`, no root, no custom protocol code.

## P1. Ask the user which exit countries they want
Ask first (e.g. `JP,KR,US` or "all available"). Only build the countries the user asked for.

## P2. Build seeds
~~~bash
cd paas-persistent
python3 scripts/build_seeds.py --countries JP,KR,US --out rootfs/etc/app/seeds
~~~
If a requested country has no reachable volunteer gateway, the script says so. **Report it honestly; never silently substitute another country or a datacenter IP.**
Adjust `core.yaml` / `edge.conf` listeners and paths if the country set differs from the 13-country template.

## P3. Fill placeholders and add binaries
- `rootfs/etc/app/core.yaml`: replace `<YOUR_UUID>` with a fresh random UUID.
- `rootfs/etc/app/edge.conf`: replace `<YOUR_FEED_TOKEN>` with a fresh random token.
- Put binaries in `rootfs/usr/local/bin/`: `core` (official Mihomo linux-amd64 with gVisor), `edge` (Caddy linux-amd64), `refresh` (`cd refresh && CGO_ENABLED=0 go build -o ../rootfs/usr/local/bin/refresh .`).

## P4. Deploy with neutral names
Deploy to a free container PaaS (reference: Unikraft Cloud, 512 MiB, `Kraftfile`; other Linux container PaaS: `Dockerfile`). Use neutral service, image, path and variable names with no proxy/protocol feature words. The container listens on 8080; the platform must terminate TLS on 443 and forward to 8080. Record the assigned domain as `<YOUR_DOMAIN>`.

## P5. Build the combined subscription
~~~bash
python3 scripts/make_feed.py --domain <YOUR_DOMAIN> --uuid <YOUR_UUID> --countries JP,KR,US   --out rootfs/etc/app/feed/list.txt --plain links.txt
~~~
The feed is served at `https://<YOUR_DOMAIN>/feed-<YOUR_FEED_TOKEN>`.

## P6. Verify every country before delivery (mandatory)
~~~bash
python3 scripts/verify_countries.py --feed-url https://<YOUR_DOMAIN>/feed-<YOUR_FEED_TOKEN>
~~~
Deliver only countries where `generate_204` passes, the exit country matches the remark, and `isResidential: true`. Report any mismatch or dead country honestly to the user and let them decide (accept, retry, or change country).

## P7. Deliver
Deliver the verified links as a **plain `.txt`** (not `.base64`) plus the combined subscription URL.

## P8. Resilience (built in)
1. Per-country `fallback` group with health checks (`generate_204`, interval 10s, `lazy: false`) switches to the next healthy same-country line automatically.
2. `refresh` pulls the public VPN Gate list every `REFRESH_SECONDS` (default 2700), keeps healthy entries, adds reachable TCP candidates, and hot-reloads via the local Mihomo API. Guards: upstream fetch failure skips the round; a country with nothing healthy and nothing new keeps its old list; a failed reload restores the previous file.

---

# CF Worker Zero-VPS Full-Site Native Residential Gateway (v2 · KV Hot-Standby)

This `SKILL.md` is written for AI Agents (Grok Bot, Muse, Cursor, Claude Code, etc.) to deploy, populate, verify, and deliver a working multi-country residential broadband subscription on the user's own Cloudflare account — **with zero VPS and zero manual PROXYIP hunting**.

---

## 0. Compliance & Source Clarity (Read First)

- **100% Public Voluntary Source**: This project connects ONLY to public, voluntary **VPN Gate (SoftEther)** MS-SSTP residential gateways published openly by volunteers at `vpngate.net`. It does **NOT** scan, brute-force, or hijack unauthorized third-party ProxyIPs.
- **No Manual PROXYIP Required**: `scripts/refresh_kv_pool.py` automatically fetches, filters out datacenter/education ASNs, handshakes via MS-SSTP+PPP, and writes the verified pool directly into Cloudflare KV (`SSTP_POOL`).
- **One-Shot Deploy Discipline**: Never repeatedly modify Worker variables or redeploy the Worker script to rotate nodes. Deploy `worker/worker.js` **once**, bind `ENTRIES_KV`, and perform all future node rotations strictly by updating KV key `SSTP_POOL`.

---

## 1. Ask the User Which Exit Countries They Want

Before running the pool refresh, ask the user which exit countries they want (e.g., `US`, `JP`, `KR`, `TH`, `VN`, `GB`, `HK`, or "all available").
- Always verify the **actual exit country** and `isResidential: true` via `verify/verify.sh`.
- If a requested country currently has no alive voluntary MS-SSTP gateway (for example HK or GB may be temporarily absent in the public list), **report that honestly** — never silently substitute another country or a datacenter/university IP.

---

## 2. Step-by-Step Autonomous Deployment

### Step A: Generate Fresh Credentials & Bindings
1. Generate a fresh random UUID (`YOUR_UUID_HERE`) and 16-char hex `SUB_TOKEN` (`YOUR_SUB_TOKEN`).
2. Create a Cloudflare KV namespace (e.g., `home-edge-kv`) and record its `CF_KV_NAMESPACE_ID`.
3. Copy `worker/worker.js` to a local temporary build file, replace `YOUR_UUID_HERE`, `YOUR_SUB_TOKEN`, and `YOUR_WORKER_DOMAIN`.
4. **Custom Domain Priority**: If the user has a custom domain (free 10-year or 1-year domains included) on Cloudflare, bind a custom route (e.g., `gw.YOUR_DOMAIN`) instead of `*.workers.dev`, which is prone to TLS handshake timeouts in mainland China.

### Step B: Deploy Worker Once (Preventing Error `1101`)
- Upload via `multipart/form-data` with explicit `filename=worker.js` matching `metadata.json` (`"main_module": "worker.js"`) and KV binding `ENTRIES_KV`:
  ```bash
  curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/scripts/$CF_WORKER_NAME" \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    -F 'metadata={"main_module":"worker.js","compatibility_date":"2025-01-01","bindings":[{"name":"ENTRIES_KV","namespace_id":"'"$CF_KV_NAMESPACE_ID"'","type":"kv_namespace"}]};type=application/json' \
    -F "worker.js=@./worker.build.js;filename=worker.js;type=application/javascript+module"
  ```
- Keep all Base64-encoded protocol literals untouched in `worker/worker.js` to prevent static signature `1101` blocks.
- Confirm `GET https://YOUR_WORKER_DOMAIN/` returns `HTTP 200 ok`.

### Step C: Populate KV Dynamic Hot-Standby Pool (`SSTP_POOL`)
- Run:
  ```bash
  python3 scripts/refresh_kv_pool.py --countries "US,JP,KR,TH,VN" --max-per-country 6
  ```
- Confirm `GET https://YOUR_WORKER_DOMAIN/json-YOUR_SUB_TOKEN` returns `poolMeta.source == "kv"` and `count > 0`.
- For ongoing maintenance, re-run `scripts/refresh_kv_pool.py` on a schedule (e.g. every 6-12 hours). The Worker caches `SSTP_POOL` in memory for 60s and picks up new nodes automatically **without redeploying**.

### Step D: Mandatory End-to-End Verification (`verify/verify.sh`)
Never deliver unverified links. Fetch the raw plaintext subscription and test through local `xray`:
```bash
curl -s "https://YOUR_WORKER_DOMAIN/sub-YOUR_SUB_TOKEN?raw=1" > ./sub-raw.txt
chmod +x verify/verify.sh
./verify/verify.sh ./sub-raw.txt xray 6
```
Every delivered node MUST pass:
1. `http://www.gstatic.com/generate_204` -> `HTTP 204` (non-CF site).
2. `https://my.ippure.com/v1/info` -> `isResidential: true` and low `fraudScore`.
3. `https://ipinfo.io/json` -> confirms full-site non-CF traffic exits via the residential ISP IP.

### Step E: Deliver Plaintext `.txt` Subscription
- Deliver the verified `vless://` links as a **plain `.txt` file** (not `.base64`) so the user can open and copy directly into Shadowrocket / v2rayN / Clash Meta, along with their online subscription URL `https://YOUR_WORKER_DOMAIN/sub-YOUR_SUB_TOKEN`.

---

## 3. Honest Caveats to Communicate to the User
- **Latency & Use Case**: User-space pure-JS TCP over SSTP typically takes `1.5s–4.5s` for initial `generate_204` handshake. Ideal for opening US/JP/KR region-locked apps, browsing, and account checks — not for 4K streaming or UDP gaming.
- **Volunteer Stability**: Volunteer home routers go offline periodically; KV hot-standby refresh + per-country `BACKUPS` racing mitigates outages, not eliminates them.
- **Banking Security Warning**: Never use shared public volunteer exits for primary bank accounts, brokerage accounts, or high-value payment accounts (IP churn triggers bank risk controls). Use a dedicated SIM/eSIM or self-owned home router for banking.
