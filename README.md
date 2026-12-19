# CF Worker 免 VPS · 全站真家宽 2.0 (KV 动态热备版)

> **0 VPS · 纯 JS 用户态协议栈 · 全站原生真家宽 · Cloudflare KV 动态热备（换血永不重部署，防 CF 封号）**

本项目通过单个 Cloudflare Worker 内置的纯 JavaScript 用户态网络栈（`VLESS + WS + TLS -> MS-SSTP + PPP + IPv4 + TCP`），直连公开自愿共享的全球志愿者家宽网关（VPN Gate MS-SSTP），让所有流量——包括**没有套 Cloudflare 的网站**——都从真实的各国运营商家庭宽带出口出去。

---

## 为什么做 2.0？（对比 1.0 借门方案的三大升级）

| 维度 | 1.0 借 ProxyIP 门方案 | 2.0 纯 JS + KV 热备方案（本仓库） |
|---|---|---|
| **生效范围** | 仅对套了 CF CDN 的网站生效 | **全网全站生效**（实测 `gstatic.com` / `ipinfo.io` / `my.ippure.com` 全走真家宽） |
| **落地池来源** | 需要自己满世界找 PROXYIP | **内置公开合规源自动筛池**（`scripts/refresh_kv_pool.py` 自动抓 VPN Gate 志愿家宽并过滤机房 ASN） |
| **换血与防封号** | 每次换节点都要改变量/重部署，易触发 CF 封号 | **KV 动态热备（`SSTP_POOL`）**：Worker 只部署一次，后续换血只写 KV，订阅链接永不变 |
| **容灾机制** | 单点断连 | **同国别 `BACKUPS` 自动竞速切换** + 60 秒内存缓存 + KV 异常自动回退 |

---

## 仓库六件套结构

```text
.
├── worker/
│   ├── worker.js                 # 完整可部署的脱敏版 Worker（含 KV 热备、Base64 防 1101、零缓冲 flush）
│   └── worker_158_pure_js.js     # 精简教学版 158 行纯 JS 协议栈参考
├── scripts/
│   ├── refresh_kv_pool.py        # 全自动抓池 -> 过滤机房 ASN -> SSTP+PPP 实拨 -> 写 CF KV (SSTP_POOL)
│   ├── probe_vpngate_sstp.py     # 单点/批量 MS-SSTP 握手探测工具
│   └── refresh_sstp_entries.py   # 国内 5G 优选入口 IP 刷新脚本
├── verify/
│   └── verify.sh                 # 本地 xray 端到端验真脚本（204 + IPPure 住宅纯度 + ipinfo 全站校验）
├── config.example.env            # 配置模板（全占位符）
├── SKILL.md                      # 写给 AI Agent（Grok Bot / Muse / Cursor / Claude Code）的一步到位部署说明书
├── DESENSITIZATION-CHECKLIST.md  # 开源去敏检查清单
├── STABILITY.md                  # 稳定性实话与适用边界
└── LICENSE                       # MIT License
```

---

## 实测参考数据（2026-12-19 全链路实测）

从 53 个存活公开 MS-SSTP 网关中抽测 18 条，剔除 2 条非住宅（教育网/非住宅段），留存 **16 条 6 国 100% 真家宽（`isResidential: true`，`FraudScore 0~8`）**；升级 KV 动态热备后走本地 `xray -> CF 优选入口 -> Worker -> 家宽出口` 抽测 5 国：

- **美国 Allo Fiber**：`generate_204` 1494ms，`isResidential: true`，`fraudScore: 0`
- **日本 SoftBank**：`generate_204` 4354ms，`isResidential: true`，`fraudScore: 3`，`ipinfo.io` 实测出 `AS17676 SoftBank Corp.`
- **韩国 LG U+**：`generate_204` 3468ms，`isResidential: true`，`fraudScore: 2`，`ipinfo.io` 实测出 `AS3786 LG DACOM`
- **泰国 AIS Fibre**：`generate_204` 4355ms，`isResidential: true`，`fraudScore: 8`，`ipinfo.io` 实测出 `AS133481 AIS Fibre`
- **越南 FPT Telecom**：`generate_204` 10255ms，`ipinfo.io` 实测出 `AS18403 FPT Telecom`

---

## 一句话交给 AI Agent 自动部署

把下面这段直接复制给支持工具调用的 AI Agent（如 Grok Bot / Muse / Cursor / Claude Code）：

```text
读取本仓库的 SKILL.md，严格按里面的步骤在我自己的 Cloudflare 账号上部署 worker/worker.js：
1. 生成全新的随机 UUID 和 SUB_TOKEN，创建并绑定 ENTRIES_KV；
2. 用 multipart/form-data 一次性部署到位（不要反复改变量重部署），优先绑定我的自定义域名；
3. 先问我想选哪些国家的出口，然后运行 scripts/refresh_kv_pool.py 把实测通过的公开志愿者家宽写入 KV 键 SSTP_POOL；
4. 用 verify/verify.sh 跑本地 xray 端到端验真（必须同时过 generate_204、my.ippure.com 的 isResidential=true 和 ipinfo.io），只保留验真通过的节点，最后输出明文 .txt 订阅给我。
```

---

## 丑话说在前头（必读）

1. **只给产能，不给现货**：本仓库不含任何现成私密节点或他人账号，跑起来靠你自己的免费 Cloudflare 账号 + 公开志愿者家宽源。
2. **不是自有固定家宽**：志愿者家宽随时可能下线或换 IP，本方案通过 KV 自动换血 + 同国别 `BACKUPS` 竞速缓解断流，但稳定性仍不如自建 VPS（内核态转发）。
3. **纯 JS 用户态延迟**：首包 `204` 普遍在 `1.5s~4.5s`，适合打开美区/日韩区 App、注册验号、日常浏览，不适合看 4K 视频或打游戏。
4. **严禁用于重要银行主力号**：公共志愿者出口存在 IP 频繁变动与多人共用风控，切勿用来登录美国主力银行、券商或高价值支付账号；核心金融账号请务必使用独占原生手机卡/eSIM 或自有固定宽带。
