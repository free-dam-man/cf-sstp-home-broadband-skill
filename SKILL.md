---
name: cf-sstp-home-broadband
description: "One-shot AI Agent deployment skill for a zero-VPS Cloudflare Worker pure-JS MS-SSTP multi-country native residential broadband gateway with Cloudflare KV dynamic hot-standby pool (SSTP_POOL) and automated local xray verification."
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
