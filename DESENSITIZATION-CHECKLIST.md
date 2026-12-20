# Desensitization Checklist / 去敏检查表

Before publishing or forking this repository publicly, verify **every item below** returns zero hits across both the working tree and full `git log -p` history:

- [ ] **No real UUID**: Replace with `YOUR_UUID_HERE`.
- [ ] **No real subscription token**: Replace with `YOUR_SUB_TOKEN`.
- [ ] **No real custom domain or workers.dev URL**: Replace with `YOUR_WORKER_DOMAIN`.
- [ ] **No Cloudflare API Token / Account ID / KV Namespace ID**: Replace with `YOUR_CLOUDFLARE_API_TOKEN`, `YOUR_CF_ACCOUNT_ID`, `YOUR_KV_NAMESPACE_ID`.
- [ ] **No personal VPS IP or private residential IP**: Only public voluntary VPN Gate gateways fetched dynamically at runtime.
- [ ] **No personal social handles, emails, or local absolute paths**: Strip all X/Twitter handles, personal emails, and machine-specific paths.
- [ ] **No committed `.env` or live subscription `.txt` files**: Keep secrets strictly in local environment variables.

## Quick Automated Audit Command

```bash
git grep -nE "YOUR_REAL_DOMAIN|sub-[0-9a-f]{8,}|Bearer [A-Za-z0-9_-]{20,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}" || echo "CLEAN"
```

## PaaS Persistent Edition additions

- [ ] `paas-persistent/rootfs/etc/app/core.yaml` still contains only `<YOUR_UUID>`.
- [ ] `paas-persistent/rootfs/etc/app/edge.conf` still contains only `<YOUR_FEED_TOKEN>`.
- [ ] No generated `seeds/<cc>.yaml`, `feed/list.txt`, `links.txt`, or downloaded binaries (`core`, `edge`, `refresh`) are committed.
- [ ] No platform-assigned domain (`*.unikraft.app` or other), namespace, service name tied to an account, or exit IP.
