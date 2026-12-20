# Free Container PaaS Persistent Edition · 免费容器 PaaS 常驻版（推荐）

> **0 VPS · 0 信用卡 · 0 `/dev/net/tun` · 0 root · 0 自写协议代码**
> 现成开源组件：Mihomo（用户态 OpenVPN 出口）+ Caddy（路径分流 / 合并订阅 / 封面页）+ 一个定时拉新热重载小程序。

本目录是"免 VPS 真家宽"的**常驻容器版**模板。它把多国公开志愿者家宽（VPN Gate 公开 OpenVPN 网关）挂进**一个免费常驻容器**里，每个国家一个路径，合成**一条合并订阅**，并且自带两层自动保活。

---

## 为什么推荐它，而不是无状态的 CF Workers 免费版

| 维度 | CF Workers 免费版（`worker/`） | 免费容器 PaaS 常驻版（本目录） |
|---|---|---|
| 运行模型 | 无状态，每次请求都是新的执行上下文 | 常驻进程，隧道拨通后一直保持 |
| 浏览器并发 | 一个网页会同时开 30~50 条连接，每条都要重新做一遍 SSTP + PPP 握手 | 隧道常驻，新连接直接复用已建立的隧道 |
| CPU 限制 | Workers 免费版单次请求 CPU 上限 10ms | 512MB 常驻容器，没有这种单请求 CPU 上限 |
| 大陆实测体感 | 单条测速能通，但真实浏览网页容易卡住 | 10MB 下载连测 3 次 2.6~2.8 MB/s；20 并发 HTTPS 大多数 1.5~3.6 秒完成 |
| 保活 | KV 热备池 + 同国别 BACKUPS | 同国 `fallback` 测活切备 + 定时拉新 + 热重载 |

诚实说明：常驻版解决的是"每条连接重新握手"和"10ms CPU"这两个瓶颈；志愿者家宽本身仍会下线，所以才需要下面的两层保活。

---

## 架构

```text
客户端 (Shadowrocket / v2rayN / Clash Meta)
   |  VLESS + WS + TLS :443   (平台自带的 TLS 入口，映射到容器 8080)
   v
edge (Caddy, :8080)
   |-- /feed-<YOUR_FEED_TOKEN>  -> 合并订阅 (Base64 vless 列表)
   |-- /ch/jp  -> 127.0.0.1:18100 \
   |-- /ch/kr  -> 127.0.0.1:18101  }  core (Mihomo) 本机监听
   |-- /ch/... -> ...              /
   `-- 其它路径 -> 普通封面页 "Service is running."

core (Mihomo)
   每个国家一个 VLESS 监听 -> 规则 IN-NAME 路由到该国 HOME-<CC> fallback 组
   fallback 组 -> 该国 proxy-provider (file, /tmp/lists/<cc>.yaml)
   provider 里每条 = 一个 Mihomo 用户态 OpenVPN 出口 -> 志愿者家宽

refresh
   每 REFRESH_SECONDS 秒拉一次 VPN Gate 公开列表 -> 保留仍健康的条目 -> 补新的可达 TCP 条目
   -> 原子写文件 -> 调 Mihomo 本地 API 热重载该国 provider
```

---

## 目录结构

```text
paas-persistent/
├── Kraftfile                         # Unikraft Cloud 构建描述（rootfs = ./rootfs）
├── Dockerfile                        # 其它标准 Linux 容器 PaaS 用
├── config.example.env                # 拉新程序可选调参
├── rootfs/
│   ├── usr/local/bin/start.sh        # 启动 core + refresh + edge（二进制需自行下载/编译，不入库）
│   └── etc/app/
│       ├── core.yaml                 # Mihomo 配置模板（<YOUR_UUID>）
│       ├── edge.conf                 # Caddyfile 模板（<YOUR_FEED_TOKEN>）
│       └── seeds/
│           ├── countries.txt         # 启用的国家列表
│           └── xx.yaml.example       # 单国种子 provider 格式示例（真实文件由脚本生成，不入库）
├── refresh/                          # 定时拉新 + 热重载（Go 源码）
└── scripts/
    ├── build_seeds.py                # 拉 VPN Gate 公开列表 -> 生成各国种子
    ├── make_feed.py                  # 生成合并订阅文件
    └── verify_countries.py           # 逐国端到端验真（204 + 出口国家 + isResidential）
```

平台要求：任意能跑 amd64 Linux 容器、内存 >= 512MB、提供 HTTPS 入口并转发到容器 HTTP 端口的 PaaS 都可以（实测参考：Unikraft Cloud 新加坡区，512 MiB 常驻实例）。**不需要 `/dev/net/tun`，不需要 root**，因为 Mihomo 用纯用户态网络栈跑 OpenVPN。

中性命名：服务名、镜像名、路径、文件名、环境变量一律用中性名字（`core`、`edge`、`refresh`、`harbor` 之类），不要带代理或协议特征词。

---

## 两层保活

### 第一层：同国 `fallback` 测活 + 自动切备
- 每个国家一个 `fallback` 组，引用该国的 file provider。
- provider 与组都开启健康检查：`url: http://www.gstatic.com/generate_204`，`interval: 10`，`lazy: false`（没人用时也持续测活）。
- 当前出口测活失败，组自动切到同国下一条健康的备用线，订阅链接和节点名都不变。

### 第二层：定时拉新 + 热重载换血
- `refresh` 启动后先等 core 的本地 API 就绪，延迟 `FIRST_REFRESH_DELAY`（默认 300 秒），之后每 `REFRESH_SECONDS`（默认 2700 秒 = 45 分钟）执行一轮。
- 每轮对每个国家：
  1. 通过本地 API 读取该国 provider 当前各条的 `alive` 状态，**仍健康的条目优先保留**；
  2. 从最新 VPN Gate 列表里补入**可达的 TCP** 新条目，按列表速度排序，直到 `MAX_PER_COUNTRY`（默认 4）；
  3. 原子写入 `/tmp/lists/<cc>.yaml`，再 `PUT /providers/proxies/<cc>` 热重载，不重启进程、不掉订阅。
- **安全保护（绝不误清空）**：
  - 上游列表拉取失败或为空：整轮跳过，原列表不动；
  - 某国既没有健康旧条目、也没有可达新条目：保留原列表；
  - 热重载失败：恢复上一版文件并再次重载；
  - 只补 TCP 候选：实测把未探测的 UDP 候选加进去，会把原本健康的 UDP 出口弄挂。
- 注意：拉新只判断可达性，住宅属性仍需按 `verify_countries.py` 定期抽查。

---

## 部署步骤（概要）

1. **先问用户想要哪些国家的出口**，写进 `--countries`。
2. 生成种子：`python3 scripts/build_seeds.py --countries JP,KR,US --out rootfs/etc/app/seeds`。某国当前没有可达网关时脚本会明确提示，**如实告诉用户，不要用别的国家顶替**。
3. 替换占位符：`core.yaml` 里的 `<YOUR_UUID>`（新随机 UUID），`edge.conf` 里的 `<YOUR_FEED_TOKEN>`（新随机 token）。
4. 放入二进制：Mihomo（`core`，需带 gVisor 的官方构建）、Caddy（`edge`）、`refresh`（`cd refresh && go build`）。
5. 部署到免费容器 PaaS，拿到平台分配的 HTTPS 域名 `<YOUR_DOMAIN>`，确认容器监听 8080 且平台把 443 转到 8080。
6. 生成订阅：`python3 scripts/make_feed.py --domain <YOUR_DOMAIN> --uuid <YOUR_UUID> --countries ... --out rootfs/etc/app/feed/list.txt`（也可以部署后手动上传）。
7. **交付前逐国验真**：`python3 scripts/verify_countries.py --feed-url https://<YOUR_DOMAIN>/feed-<YOUR_FEED_TOKEN>`。只交付 204 通过、出口国家与备注一致、`isResidential: true` 的国家；不一致就如实报告。
8. 以**明文 `.txt`** 交付节点清单，附合并订阅链接。

---

## 实测参考（2026-12-20，Unikraft Cloud 新加坡 512 MiB 常驻实例，Mihomo v1.19.33）

合并订阅 13 国逐国端到端实测，**13/13 `isResidential: true`，出口国家全部与备注一致**：

| 节点备注 | 运营商 | FraudScore |
|---|---|---|
| JP-SoftBank-Home | SoftBank | 1 |
| KR-SKB-Home | SK Broadband | 0 |
| US-GCI-Home | Alaska GCI | 5 |
| CA-Bell-Home | Bell Sympatico | 10 |
| VN-FPT-Home | FPT Telecom | 3 |
| TH-AIS-Home | AIS | 3 |
| MX-TotalPlay-Home | TotalPlay | 9 |
| AR-Claro-Home | Claro | 6 |
| AE-Etisalat-Home | Etisalat | 9 |
| EC-ETAPA-Home | ETAPA | 9 |
| HU-MagyarTelekom-Home | Magyar Telekom | 7 |
| UA-Corbina-Home | Corbina | 2 |
| RU-Komtehcentr-Home | Komtehcentr | 5（首次请求 25 秒超时，第二次 2.2 秒） |

速度参考（单国日本版）：10MB 下载 3 次 2.6~2.8 MB/s；20 并发 HTTPS 大多数 1.5~3.6 秒，混合并发三轮中偶发 1 次约 40 秒超时和 1 次 28.7 秒长尾。以上是从测试机发起的测量，不代表中国大陆手机网络的体感，请以用户自己的设备实测为准。

---

## 边界

- 志愿者家宽不是自有固定家宽，会下线；两层保活降低断流概率，但不能保证永远在线。
- 容器平台的免费额度、常驻策略可能变化，以平台当前条款为准。
- 不要用公共志愿者出口登录主力银行、券商或高价值支付账号。

---

## 双源累积池拉新与 512 MiB 扩容调优（20+ 国）

官方 `/api/iphone/` 接口单次仅返回约 100 台轮换抽样节点，覆盖国家较少。`refresh/main.go` 现已内置**双源拉新**：

1. **主源**（`FEED_SOURCE`）：官方 `https://www.vpngate.net/api/iphone/`
2. **累积镜像源**（`MIRROR_INDEX` / `MIRROR_BASE`）：默认接入社区累积镜像 `GeorgeXie2333/vpngate-list-mirror` 的 `pool/servers.json`。程序采用**流式 JSON 解码**，仅在内存中保留目标国家的 TCP 元数据；仅当某国健康节点数不足 `MAX_PER_COUNTRY` 时，才先做 TCP 探活，再按需拉取单个约 13 KB 的 `pool/configs/<sha256>.json`，避免在 512 MiB 容器内产生内存峰值。

**20~30 国同容器内存调优建议（512 MiB 实例）：**
- `core.yaml` 中各 `proxy-providers` 与 `proxy-groups` 的健康检查 `interval` 建议设为 `30`（而非 `10`），避免大量节点高频同时握手。
- `MAX_PER_COUNTRY` 默认设为 `3`。
- `start.sh` 已为三个 Go 进程分别设置 `GOMEMLIMIT`（`core` 280MiB / `edge` 64MiB / `refresh` 48MiB），实测 26~30 国常驻总 RSS 约 115 MiB，在 512 MiB 容器内余量充足。
