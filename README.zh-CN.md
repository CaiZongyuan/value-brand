<a id="value-brand"></a>
<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="products/fioly/desktop/linux-dark.png" />
    <img src="products/fioly/desktop/linux-light.png" width="80" height="80" alt="" />
  </picture>
  <br />fioly
</h1>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center">
  基于 <strong>Value Brand</strong> 白标模板构建的自托管 AI 助手、人机混合群聊与本地优先轻应用平台。<br />
  <strong>独立纯 Rust/Axum 控制面（零 Hono）· 按需拉起 Pi IPC Worker · 内嵌 SQLite WAL · 内置 SSE · 零 Docker <code>systemd</code> 与瘦身 Docker · 覆盖 Web / 桌面 / Android / iOS</strong>
</p>

<p align="center">
  <a href="#为什么选择-fioly">为什么选择 Fioly</a> ·
  <a href="#架构设计">架构设计</a> ·
  <a href="#性能测试">性能测试</a> ·
  <a href="#下载与升级">下载</a> ·
  <a href="#本地运行">本地运行</a> ·
  <a href="#部署与定制">自托管与定制</a> ·
  <a href="https://github.com/CaiZongyuan/value-brand/generate">使用此模板</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/fioly-zh-dark.webp" />
  <img src="docs/images/fioly-zh-light.webp" width="100%" alt="Fioly 演示界面，Fio 的时光花园、最近话题和一项待确认事项" />
</picture>

你可以在手机上让个人助手 **Fio** 规划京都五日行，一键把回复保存为离线行李清单或交互式旅行账本；回到电脑接着聊；在群里邀请朋友和专属活动助手一起查票、投票；或者直接基于同一套模板换标部署属于你自己的 AI 产品。

> **发行版说明**：**服务端 `v0.9.1`**（独立 Rust/Axum 静态 musl 二进制 + `fioly` systemd CLI + Tier-1 瘦身 Docker 镜像）已在 [`server-v0.9.1`](https://github.com/CaiZongyuan/value-brand/releases/tag/server-v0.9.1) 与 [GHCR](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand) 正式发布。下文桌面/Android 客户端安装包目前仍指向最近一次客户端正式标签 `v0.7.0`，待下个客户端版本一并更新。

---

## 为什么选择 Fioly

市面上的自托管 AI 工具要么只是单页聊天壳，要么动辄依赖 Redis、PostgreSQL、独立消息队列和数 GB 内存。**Fioly / Value Brand** 专为“单台轻量主机长期稳定运行 + 私有数据留在用户设备”而设计：

| 核心优势 | 你能直接获得什么 |
| --- | --- |
| **生产空闲仅 ~13.5 MiB RSS，零 Docker、零外部数据库与消息中间件** | 单一 **17 MB** 静态 musl Rust/Axum 二进制直接托管 Web SPA、认证、消息、协作数据空间、附件、SSE、计费与后台任务，底层为内嵌 **SQLite WAL**（1 写 Actor + 6 只读连接池）。生产空闲内存从 `199.2 MiB`（`v0.6.2`）→ `17.8 MiB`（`v0.9.0` Docker）→ **`13.45 MiB`**（`v0.9.1` 原生 `systemd`，**空闲 0 个 Node 进程**）。 |
| **按需拉起 AI Worker，空闲缩容到 0** | 已彻底移除 Hono 与常驻 Node 服务（`pnpm run audit:no-hono`）。仅在发生真实 LLM 助手回合时通过 4 字节帧定界 JSON-RPC stdio 按需拉起单文件 `1.13 MiB` `pi-worker.min.mjs`，空闲超时自动回收；即使停用模型，登录、聊天、同步与协作应用照常运行。 |
| **26.3 MB 极速原生升级与在线 WAL 备份** | 支持裸机 Linux `systemd` + [`deploy/fioly.sh`](deploy/fioly.sh)：`sudo fioly update` 每次仅拉取 **26.3 MB** 校验包，零停机执行 WAL 安全在线备份（`value-brand-control --backup`）、2 秒原子切链、自更新 CLI，启动失败自动回滚版本与数据；同时保留瘦身 Docker 镜像（GHCR 压缩仅 **98.3 MB**）。 |
| **Web-first 统一轻应用平台与本地优先数据空间** | 在对话里生成清单、记账本或完整的多文件 React/TSX 轻应用（`window.app.*` 兼容器 `window.fioly.*`），四端均运行在严格 HTTP CSP 沙箱（`sandbox allow-scripts; frame-ancestors 'self'`）内，**完全离线零云端成本**；按需开启 7 天链接分享、实时协作 DataSpace（三路合并）或个人多端同步。 |
| **跨设备执行与本机隐私审批** | 网页搜索、只读 MCP（令牌仅存本机内存）、设备日历、电脑本地文件与健康摘要均在**获准的用户设备**上执行，无需把个人密钥和私有资料交给第三方云端。 |
| **人机同群，权限与预算边界清晰** | 助手在真人日常聊天中保持静默，仅在结构化 `@提及` 或直接回复时唤醒；成员进出群严格按可见窗口隔离历史；个人、社群公共与运营模型预算分账管理。 |
| **端侧语音、克制界面与白标模板** | 支持离线 TinyASR 听写与 Android 端侧 Q8 NeuTTS Mini 1 语音合成（重复句起播 **821 ms**）；交互式自然光花园（**空闲 CPU 0.04%**）；支持 `MODULES=community` / `empty` 与 `VALUE_BRAND_PRODUCT=blank` 全套换标。 |

---

## 架构设计

Fioly 采用**独立纯 Rust 控制面架构**，围绕三条工程原则设计：**（1）100% HTTP 接口、认证、消息、统一 DataSpace、多渠道模型调度与计量、持久任务、本地/S3 附件、Web SPA 与内置 SSE 由单一 Rust/Axum 进程直连 SQLite WAL 承担；（2）真实 LLM Agent 回合隔离在按需拉起、空闲归零的 `pi-worker.min.mjs` 子进程中；（3）涉及用户隐私或外部网络的设备工具留在获准客户端执行**（[ADR 0019](docs/adr/0019-axum-control-plane.md) · [ADR 0023](docs/adr/0023-client-tools.md) · [ADR 0025](docs/adr/0025-optional-postgresql.md) · [ADR 0026](docs/adr/0026-unified-dataspace-and-runtime-lifecycle.md)）。

```mermaid
flowchart LR
  subgraph Clients["多端客户端（共享 TS 核心 + 平台原生 SQLite 宿主）"]
    Web["Web 端（React 19 + Worker + IndexedDB + S2 沙箱）"]
    Desktop["Electron 桌面端（本地 SQLite + Native Builder）"]
    Mobile["Android / iOS（Capacitor + 原生 SQLite + 隔离沙箱）"]
    Guard["社群值守电脑（管理员配对设备）"]
  end

  subgraph Server["单机服务端实例（127.0.0.1:4310）"]
    Axum["Rust / Axum 独立控制面（17 MB 静态 musl：SPA、认证、消息、DataSpace、模型与计费、任务、S3/附件、SSE）"]
    Pi["按需 Pi Worker（pi-worker.min.mjs，1.13 MiB，空闲 0 进程）"]
    SQLite[("内嵌 SQLite WAL（1 写 Actor + 6 只读连接池）")]
  end

  subgraph Optional["可选外部服务（按需启用）"]
    Models["OpenAI / Anthropic 多渠道直连"]
    NewAPI["New API 网关（可选）"]
    S3["RustFS / S3 对象存储（可选）"]
  end

  Clients -->|"HTTPS + 内置 SSE"| Axum
  Axum <-->|"WAL 读写"| SQLite
  Axum <-.->|"4 字节帧定界 JSON-RPC stdio（仅 LLM 回合）"| Pi
  Pi -.-> Models
  Axum -.-> Models
  Axum -.-> NewAPI
  Axum -.-> S3
```

### 各层职责与故障隔离

| 层级 | 技术栈 | 核心职责 | 容错与隔离边界 |
| --- | --- | --- | --- |
| **独立 Rust 控制面**（[`crates/control-plane`](crates/control-plane/)） | Rust 2024、Axum 0.8、Tokio、内置 `rusqlite` | 预压缩 Web SPA 与 `/fioly-sandbox.html` S2 CSP、认证（scrypt）、同步、内置 SSE（`/api/realtime/events`）、真人与人机群聊、统一 DataSpace（主体隔离 ACL + CAS + 三路合并）、多渠道直连与 New API 网关及计量、单唤醒持久任务调度、本地/S3 附件、APNs/FCM 推送、运维子命令（`--instance` / `--bootstrap` / `--backup` / `--healthcheck` / `--version`） | 单一静态 musl 二进制，零 Hono 依赖（`pnpm run audit:no-hono`）；即使停用模型或缺少 `pi-worker`，登录、消息、同步与协作空间仍完整可用。 |
| **按需 Pi Worker**（[`apps/runtime-worker`](apps/runtime-worker/)） | 单文件 `dist/pi-worker.min.mjs`（`1.13 MiB`）+ 私有 Node 24 | 承载真实 LLM Agent 回合流式执行（`turn.stream` / `run.start` / `run.cancel` / `catalog.models` / 双向 `host.tool_call`） | 由 `PiSupervisor` 通过 4 字节大端长度前缀 JSON-RPC 2.0 stdio 按需拉起，空闲超时自动回收（**空闲 0 进程**）。 |
| **数据存储**（[ADR 0025](docs/adr/0025-optional-postgresql.md)） | **SQLite WAL**（默认）+ 可选 S3/RustFS | 单文件 ACID 事务（91 张表、20 个触发器）、1 写 Actor（`wal_autocheckpoint=0` + 异步 `PASSIVE` checkpoint）+ 6 只读连接池、原生在线 `VACUUM INTO` 备份（`--backup`） | 明确坚持 SQLite WAL 单机零外部数据库运维方案；实测 `v0.6.2` 56 表旧库平滑升级至 91 表 100% 零数据丢失。 |
| **实时推送**（[ADR 0021](docs/adr/0021-independent-instance.md)） | **内置 SSE**（默认） | 仅推送极简 `{seq}` 变更提示与 ~15 秒心跳，客户端凭游标按权限增量拉取（`GET /api/sync?after=...`） | 无活跃连接时自动停采；仅旧 Docker 镜像（如 `v0.7.0`）或显式 `VIVIAN_REALTIME=centrifugo` 时启用兼容 WebSocket 通道。 |
| **Web-first 轻应用平台与设备工具**（[ADR 0020](docs/adr/0020-app-contract-and-renderers.md)、[ADR 0023](docs/adr/0023-client-tools.md)、[ADR 0026](docs/adr/0026-unified-dataspace-and-runtime-lifecycle.md)） | `packages/app-sdk`、`packages/app-runtime`、`packages/app-sync`、QuickJS WASM、`esbuild-wasm` | L1 零构建 HTML/JS 与 L2 React/TSX 轻应用（`window.app.*` 兼容 `window.fioly.*`），四端严格 S2/S6/S7 HTTP CSP 隔离（Web / Electron / Android `JavaScriptReplyProxy` / iOS `WKContentWorld` + `WKContentRuleList`），本机搜索、只读 HTTP MCP 与设备预览 | 轻应用日常使用**零服务端计算、存储与模型费用**；所有私有设备数据均需原设备预览并逐项确认。 |
| **多端原生宿主**（[ADR 0018](docs/adr/0018-native-mobile.md)） | Electron + Capacitor 9.2 + Kotlin/Swift SQLite 宿主 + Jetpack Compose / SwiftUI 预览 | 共享契约（`packages/contracts`）、跨端 SQLite `AppDataStore`（Electron/Android/iOS）、Keystore/Keychain、日历/健康桥接、端侧 JNI NeuTTS 与 Play Store 合规风味 | 四端共享同一套 DataSpace、同步清单与沙箱安全契约。 |

延伸阅读：[技术架构文档](docs/ARCHITECHTURE.md) · [统一 DataSpace 与运行时 ADR 0026](docs/adr/0026-unified-dataspace-and-runtime-lifecycle.md) · [全部架构决策 (ADR)](docs/adr/) · [Audit-4 历史审计报告](docs/audit-4.md)

---

## 性能测试

### 1. 生产实例演进实测（`v0.6.2` → `v0.9.0` → `v0.9.1`）

以下为腾讯云 4C4G Ubuntu 24.04 真实生产主机（`https://vivian.nayoukeji.site`，`MODULES=community`、`FILE_STORAGE=local`、Caddy 反代）连续演进实测数据：

| 指标 | `v0.6.2`（Node/Hono + Docker + Centrifugo） | `v0.9.0`（独立 Axum + Docker） | **`v0.9.1`（独立 Axum + 原生 `systemd`）** |
| --- | ---: | ---: | ---: |
| **实时空闲内存（`VmRSS`）** | `199.2 MiB` | `17.8 MiB` | **`13.45 MiB`（`13,776 kB`）** |
| **空闲常驻 Node 进程数** | `1`（常驻） | `0`（按需） | **`0`（按需）** |
| **服务端升级下载体积** | `879 MB` Docker 镜像 | `442 MB` Docker 镜像 | **`26.3 MB` 静态 musl 包**（瘦身 Docker 压缩 `98.3 MB`） |
| **Rust 控制面二进制体积** | — | `27 MB`（未 strip glibc） | **`17 MB`（`strip + thin LTO` 静态 musl）** |
| **SQLite 结构与热备** | 56 表 / 2 触发器 | 91 表 / 20 触发器 | **91 表 / 20 触发器（`--backup` 在线 `VACUUM INTO` 实测通过）** |

### 2. 历史同机配对基准（Audit-4 基线）

以下数据来自 [Audit-4 性能报告](docs/audit-4/performance.md) 与 [466 项原始指标 CSV](docs/audit-4/measurements.csv)（Docker Desktop / WSL2 Linux x86_64、Intel i7-12700H、NVMe、4 vCPU / 4 GiB 配额、87 个全新数据卷、587,490 次计时请求，3 轮中位数），用于记录 `v0.7.0`（Hono + Centrifugo）向 Axum + SSE 演进的阶段基线：

社群模板 + 同机 Caddy 2 HTTPS 代理，10 RPS 混合读取连续 5 分钟稳态：

| 指标（3 轮中位数） | `v0.7.0`（Hono + Centrifugo + Caddy） | 重构版 `main`（Axum + Node + SSE + Caddy） | 变化 |
| --- | ---: | ---: | ---: |
| **空闲工作集内存**（`current - inactive_file`） | 151.77 MiB | **113.02 MiB** | **−25.5%** |
| **稳态工作集内存**（10 RPS，5 分钟） | 201.19 MiB | **115.83 MiB** | **−42.4%** |
| **稳态 CPU**（单核占比） | 4.14% | **1.85%** | **−55.3%** |
| **峰值工作集内存**（突发峰值） | 322.95 MiB | **193.19 MiB** | **−40.2%** |
| **10 RPS 混合读延迟 P50 / P95 / P99** | 3.35 / 5.09 / 6.54 ms | **1.71 / 2.77 / 3.69 ms** | **P95 −45.6%** |
| **真人私聊写入 P95** | 8.21 ms | **5.40 ms** | **−34.2%** |
| **16 并发读取吞吐** | 742.4 RPS | **1,938.3 RPS** | **+161.1%** |
| **16 并发读取 P95** | 33.93 ms | **15.02 ms** | **−55.7%** |
| **1 MiB 上传 / 8 MiB 下载 / Range 读 P95** | 54.63 / 64.47 / 26.29 ms | **19.58 / 32.11 / 10.37 ms** | **−50% 至 −64%** |
| **错误数 / OOM / Swap** | 0 / 0 / 0 | **0 / 0 / 0** | — |

<details>
<summary>收益拆解、长连接与压测、SQLite vs. PostgreSQL 对测及客观边界说明</summary>

- **收益拆解（内网直连 HTTP，不含 Caddy，社群模板）：**
  - `v0.7.0` Hono + Centrifugo：`133.25 MiB` 空闲 / `181.08 MiB` 稳态 / `4.41 ms` 读 P95
  - Hono + 内置 SSE（移除 Centrifugo）：`94.87 MiB` 空闲 / `141.12 MiB` 稳态（空闲直降 **43 MiB**）
  - **Axum + 私有 Node + 内置 SSE**：**`90.93 MiB` 空闲 / `93.17 MiB` 稳态 / `2.52 ms` 读 P95 / `1.24%` CPU**（空白模板：`91.00 / 93.20 MiB`）。
- **可选组件增量**（[`tests/optional-stack`](tests/optional-stack/README.md)）：加装 New API 约增 **+63 MiB** 空闲内存；加装私有 RustFS S3 约增 **+54–59 MiB** 空闲内存。
- **高并发长连接、批量任务与临界锁实测：**
  - **1,000 并发 SSE 重连补拉**（每人补齐 3 条漏收消息）：**P95 `1,376 ms`**，两模板共 6 轮 6,000/6,000 次全成功；在线实时变更提示 **P95 `173 ms`**。
  - **840 个模拟 AI 任务压测**（10 / 30 / 100 并发 × 3 轮 × 双模板）：**840/840 全部通过**，立即停止后重复重试零重复计费（10 并发送达 P95 `790 ms`、30 并发 `1,711 ms`、100 并发 `6,674 ms`，峰值工作集 `493–519 MiB`）。
  - **1,000 份空闲家庭共享清单**（每份 20 条目、3 成员）：内存增量仅 **`+1.03 MiB`**、CPU 增量 **`0.00%`**、磁盘增量 **`+3.73 MiB`**（[`tests/list-budget`](tests/list-budget/README.md)）。
  - **外部持 SQLite 写锁 1.5 秒时的健康检查**：从约 `1.07 s` 阻塞降至 **`2.3–2.9 ms`**。
  - **500 用户名单查询**：从 `1,001` 次全表扫描（`333–398 ms`）降至 **`1` 次扫描（`20–30 ms`）**。
- **为什么继续使用 SQLite WAL（[ADR 0025](docs/adr/0025-optional-postgresql.md)）：** 在 3 轮 15,600 笔计时写入的隔离清单/租约原型中，**SQLite WAL**（`BEGIN IMMEDIATE` + `FULL`）达到 **352–771 writes/s**（4 并发写，P95 `1.80–7.36 ms`）与 **719–1,022 writes/s**（串行写），而同机回环 **PostgreSQL 17** 为 **124–897 writes/s**（P95 `7.12–67.11 ms`，额外占 26–27 MiB 容器内存）。
- **客观边界提示：** 在 **64 并发读取**下，Axum 当前单连接写/读互斥使 P95 下降 66%（`103.3 → 35.0 ms`）但 P99 尾部升高（`472 → 739 ms`），引入独立只读连接池已在 [#3](https://github.com/CaiZongyuan/value-brand/issues/3) 跟踪；512 MiB 内存容器可通过轻量负载（0 OOM），但 100 并发 AI 任务突发峰值接近 `519 MiB`，生产建议 ≥ 1–2 GiB 内存。

</details>

### 3. 客户端、界面与端侧语音实测

| 维度 | 指标 | 实测结果 | 来源 |
| --- | --- | --- | --- |
| **Web 首包体积** | 入口 JS + CSS gzip（拆解 `PersonalMode`、`runner.ts` 与旧版 `centrifuge` 懒加载后） | **`207.8 KB`**（较优化前 `365.4 KB` **下降 43.1%**，低于 `v0.7.0` 的 `233.5 KB`） | `main` 实测 `pnpm build` |
| **Electron 桌面端** | 冷启动至登录输入框可见（3 轮中位数） | **`491 ms`**（渲染器 FCP `668 ms`） | [交付报告](docs/audit-4/delivery.md) |
| **交互式花园** | 对比视频花园（Electron，Windows i7-12700H） | 空闲内存 **`244 MiB`**（**−50.1%**），空闲 CPU **`0.04%`**（**−93.0%**，静置 20 秒自动暂停） | [性能记录](docs/performance.md) |
| **增量同步与缓存** | 首分钟前台空闲 `/api/sync` 请求 / 100 条历史尾拉载荷 | **15 → 2 次（−86.7%）** · **41.6 KB → 1.26 KB（−97.0%）** | [性能记录](docs/performance.md) |
| **Android 流式语音** | 离线 TinyASR + 端侧 Q8 NeuTTS（`v0.5.0-beta.1` → 流式版） | 重复句起播 **`2,153 → 821 ms`（−61.9%）** · 录音结束到回复起播 **`6,584 → 3,687 ms`（−44.0%）** | [性能记录](docs/performance.md) |
| **首次部署与恢复** | 缓存镜像新装 → 第二位用户互发 + 断线补拉 | **`≤ 57.1 秒`**（社群）· **`≤ 29.6 秒`**（空白）· 异常启动自动回滚 **`≤ 23.1 秒`** | [交付报告](docs/audit-4/delivery.md) |

本地可用 `pnpm bench --samples 12 --desktop`（加 `--pi` 测真实模型）复测客户端，服务端压测脚本位于 [`tests/benchmark/`](tests/benchmark/)。

---

## 下载与升级

| Fioly v0.7.0（最新正式版） | 下载 |
| --- | --- |
| Android ARM64 | [APK 安装包](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Android-v0.7.0.apk) |
| Windows x64 | [安装程序](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Windows-x64-v0.7.0.exe) |
| Linux x64 | [AppImage](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Linux-x64-v0.7.0.AppImage) |

[本版更新说明](https://github.com/CaiZongyuan/value-brand/releases/tag/v0.7.0) · [SHA-256 校验值](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/SHA256SUMS) · [最新正式版](https://github.com/CaiZongyuan/value-brand/releases/latest)

**从 Vivian 升级。** 在正式安装版打开「我的 → 软件更新」。正式安装包沿用 `Vivian-` 文件名前缀，方便旧版自动识别更新，同时保留桌面数据目录、Android 包名和自定义助手名。桌面便携版与 Android 调试/预览版需手动安装。[签名与更新机制](docs/release.md#客户端更新行为)

**首次使用。** 在登录页核对服务地址，使用该实例的账号登录或通过邀请注册（Web 用户直接打开实例 HTTPS 地址）。

**个人模式。** 直接填写允许客户端直连的 OpenAI 兼容或 Anthropic 接口地址、模型名和密钥。对话历史只保存在本机，密钥仅驻留本次会话内存。

macOS Intel 和 Apple Silicon 已通过打包演练，正式版等待 Apple 签名与公证；iOS 提供 Xcode 验证版。[macOS 构建记录](https://github.com/CaiZongyuan/value-brand/actions/runs/52904738593) · [iOS 编译指南](apps/mobile/ios/README.md)

---

## 体验 Fioly

### 把对话回复变成可离线使用的轻应用

问 Fio **「去京都五天，要带什么？帮我列一份清单。」** 或 **「帮我做一个两人旅行分账记账本。」**

1. **原位试用并一键保存。** 直接在对话里操作生成的清单、HTML 轻应用（QuickJS WASM）或 React/TSX 小应用。点击「保存到应用」会原子保留试用期间的记录，支持最多 12 个版本回溯与 JSON 导入导出。
2. **完全离线使用。** 日常打开和操作不发任何云端请求。手机或桌面安装版断网启动时，若上次本机会话仍有效，可在登录页点「离线打开本机应用」。
3. **按需开启分享、协作或跨端同步。**
   - **7 天链接分享**：选择「清单模板」（朋友另存一份自用）或「进度快照」（展示当前勾选进度），随时可在「应用 → 清单链接」撤回。
   - **协作空间**：家人或小组实时共同编辑清单，基于 CAS 自动合并无冲突修改，撤权即时生效。
   - **个人多端同步**：按应用独立勾选是否同步应用版本、使用数据与开发历史。

### 试试这四个日常入口

| 入口 | 可以做什么 |
| --- | --- |
| **助手** | 打开「装扮花园」叠加天空、山湖与花景；点铃铛查看设备或工具待确认事项，一键回到发起任务的对话。 |
| **消息** | 邀请朋友和专属活动助手同群，用 `@` 选中助手查询余票或在成员可见窗口内整理讨论。 |
| **服务** | 在事务校验下预约教练时段，或把筛选后的摘要、引用和附件转给真人顾问。 |
| **我的** | 自定义助手名称、记忆、技能、音色与外观；管理员可管理会员计划（Free / VIP / VIP Pro）、多渠道模型、群投票、活动签到与报告。 |

[社群服务与管理面板](docs/PRODUCT.md#p7-高净值社群与管理面板)

---

## 本地运行

准备 **Node.js 24.18+**、**pnpm 11** 与 Rust（[huacnlee/cargo](https://huacnlee.github.io/cargo/) 或标准 Cargo）。在仓库根目录执行：

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
pnpm run build:worker
pnpm build
pnpm dev
~~~

打开 [http://127.0.0.1:4310](http://127.0.0.1:4310)，点「用户一」填入开发账号后登录。发消息即可看到开发回显；未配模型时也可直接体验「应用 → 新建清单」，或另开浏览器配置文件登录「用户二」体验邀请与群聊。[开发账号](docs/connection-and-auth.md#开发阶段用邮箱和密码)

初始化脚本首次运行会生成 `.env`，再次运行保留已有配置。`pnpm dev` 直接启动独立 Rust/Axum 控制面（`value-brand-control --instance --dev`），底层连接 `.data/app.sqlite`，内置 SSE 并按需拉起 `dist/pi-worker.min.mjs`。测试旧版 WebSocket 时，可用 `node scripts/setup.mjs --centrifugo` 并启动 `docker compose up -d realtime`。

### 接入模型

可在管理面板在线配置，或停止开发服务后修改 `.env`：

- **多渠道直连（推荐）：** 在「管理面板 → 模型账户」添加一个或多个 OpenAI 兼容 / Anthropic 端点，独立配置密钥、模型价格与会员等级额度（Free / VIP / VIP Pro）。（[ADR 0022](docs/adr/0022-model-channels-and-settlement.md)）
- **`.env` 快速直连：** 设置 `MODEL_PROVIDER`（`openai` 或 `anthropic`）、`MODEL_ID`、`MODEL_BASE_URL` 和 `MODEL_API_KEY`，再运行 `pnpm dev`。
- **复用本机 Pi 配置：** 运行 `pnpm dev:pi`，自动读取本机 Pi 默认自定义供应商与模型。
- **可选 New API 网关：** 需要独立加权 Quota 池时接入固定版 New API，再在「管理面板 → 模型账户」同步渠道。[网关接入](docs/self-hosting.md#在-fioly-中配置-new-api) · [模型与用量](packages/model-gateway/README.md)

---

## 选择执行位置

在私人对话中点击「执行位置」，可选择**本机**、另一台在线设备或**服务器**（针对服务端可执行步骤）：

- **设备侧工具执行：** 网页搜索（Bing / DuckDuckGo）、公开 HTTPS 网页读取、查价监测、只读 HTTP MCP（令牌仅存设备内存）、电脑文件、手机日历与健康摘要均在获准设备上运行。例如从电脑询问手机日历，需先在手机「我的 → 偏好 → 本机与隐私」开启「接收我的其他设备委派」，并在手机上逐项预览确认后再发送。
- **服务端编排：** 服务端负责模型准入与调用、用量计量、计划排期提醒、群聊事务及多端持久投递；若设备工具步骤执行时所需设备离线，任务进入「等待设备」状态，不会把私有工具偷偷迁移到云端。
- **社群值守电脑：** 管理员可为公共助手（如活动查票）配对一台专用常驻电脑，凭据作用域隔离且可随时撤销，不与管理员个人会话绑定。[社群查票设备](docs/self-hosting.md#社群查票设备) · [搜索和 MCP](packages/files/README.md#设备上的搜索与-mcp)

---

## 个性化、上下文与语音

- **助手与技能：** 在「我的」中给 Fio 改名、更换伙伴（[Bloub](https://github.com/meowsora/bloub) 按需加载且支持减少动效），创建「晨间简报」「周末安排」等可复用技能。
- **高级控制：** 管理员可直接开启，普通会员在「我的 → 偏好」连续轻点 7 次版本号解锁，可切换获准模型、思考强度、工具连接及思考/工具过程展示方式。
- **上下文检查器：** 点击输入框上方用量或单独发送 `/context`，逐轮查看输入、输出、工具结果与估算/实测用量，支持调整历史条数、暂停记忆或重设起点。
- **模型账户与额度：** 为会员、社群公共助手和运营账户设置模型权限与日/月 Token 或金额预算，内置费用待核对对账机制。[网关结算](packages/new-api/README.md)

### 听写与实时语音对话

手机长按空输入框说话，松开发送、上滑取消、右滑转草稿；桌面端按住麦克风或 **Alt + S** 听写；点空输入框旁波形键进入实时通话。

Fioly 默认朗读私人对话新回复（点顶部扬声器切换）。在「我的 → 偏好 → 音色与朗读」可选 **Katy**、**Rick**，或上传/录制 8 MiB 以内的个人专属音色。[语音交互](docs/voice-research.md)

<details>
<summary>配置端侧语音识别（TinyASR）与语音合成（NeuTTS Mini 1）</summary>

请在 HTTPS 或回环地址授权麦克风。打包 **TinyASR** 时，先准备好 WebAssembly 与语言资产，再将 `VALUE_BRAND_SPEECH_RUNTIME` 指向 Speech Runtime 工程根目录后执行 `pnpm build`、`pnpm web` 或 `pnpm native:android`。[Speech Runtime Web SDK](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md#opt-in-tinyasr-recognition)

Android 正式版支持内置端侧 **Q8 NeuTTS Mini 1**（`VALUE_BRAND_ANDROID_SPEECH`）。如需为 Web/桌面提供服务端语音合成，可将 `katy.wav`、`rick.wav` 与 `transcript.txt` 放入实例 `voices/` 目录（或指定 `VALUE_BRAND_VOICE_DIR`），运行 `python scripts/serve-neutts.py /path/to/neutts-mini-1/app.py`，并在启动 Fioly 前设置 `VALUE_BRAND_NEUTTS=1`。[语音资源与许可](docs/release.md#推出版本)

</details>

---

## 部署与定制

Fioly 为 Linux amd64 主机提供**两种一等生产部署形态**，均监听回环端口 `127.0.0.1:4310` 并共用同一套 [Caddy 站点配置](deploy/Caddyfile)：

### 方案一：零 Docker 裸机 `systemd` + `fioly` CLI（推荐）

~~~sh
curl -fsSL https://github.com/CaiZongyuan/value-brand/releases/latest/download/fioly.sh -o /tmp/fioly.sh
sudo bash /tmp/fioly.sh install
fioly status

# 日常运维（每次增量仅 ~26.3 MB，2 秒原子切链，失败自动回滚）
sudo fioly update
sudo fioly backup
sudo fioly rollback
fioly logs -f -n 100

# 从既有 deploy/vivian.sh Docker 实例一键无损迁移
sudo bash /tmp/fioly.sh migrate-from-docker
~~~

自动安装静态 `musl` 二进制至 `/opt/fioly/releases/vX.Y.Z`，在 `/opt/fioly/runtime/node` 一次性准备好独立私有 Node 24（支持 `npmmirror` 镜像回退，不污染全局 Node），以零 Node 方式初始化数据库（`value-brand-control --bootstrap`）并托管为加固版 `fioly.service`（`User=fioly`、`ProtectSystem=strict`）。[原生发行版 `server-v0.9.1`](https://github.com/CaiZongyuan/value-brand/releases/tag/server-v0.9.1) · [自托管与恢复指南](docs/self-hosting.md)

### 方案二：Docker Compose（`deploy/vivian.sh`）

~~~sh
bash deploy/vivian.sh install        # 安装最新稳定版（Tier-1 瘦身镜像，压缩约 98.3 MB，内置 SSE）
bash deploy/vivian.sh install v0.9.1 # 安装指定服务端版本
bash deploy/vivian.sh update         # 升级并沿用原通道，异常自动回滚
~~~

按提示输入站点 HTTPS 地址（支持域名或 `TRUSTED_ORIGINS` 直连 IP）和首位管理员账号。部署脚本会先探测镜像能力、校验新配置，启动异常时自动回退且不影响原容器。[自托管与恢复](docs/self-hosting.md) · [服务端镜像 (GHCR)](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)

**基于模板打造自己的产品：** 点击 GitHub 上的 [Use this template](https://github.com/CaiZongyuan/value-brand/generate)。`MODULES=community` 加载完整 Fioly 社群套件，`MODULES=empty` 配合独立 `DATA_DIR` 则运行纯净个人助手 + 消息 + 轻应用内核。修改空白产品配置并在各端构建时设置 `VALUE_BRAND_PRODUCT=blank` 即可全套换标。[配置品牌与签名](docs/release.md#选择构建产品) · [模块分工](docs/ARCHITECHTURE.md#a2-模块分工)

---

## 本地构建客户端

安装版首次打开默认连接[预设服务地址](products/vivian.json)，可在登录页修改。

| 平台 | 本地构建与运行 |
| --- | --- |
| **Web** | `pnpm build` 生成静态产物；另开终端运行 `pnpm web` 开启热更新。 |
| **Electron 桌面端** | `pnpm desktop` 启动开发版；`pnpm build && pnpm package:desktop` 打包 Windows/Linux 便携版（`apps/desktop/out/Vivian/Fioly.exe`，本地联调加 `--local-server`）。 |
| **Android（原生 Compose 预览版）** | 配置 `JAVA_HOME`（JDK 21 / Android Studio JBR）与 `ANDROID_HOME`（含 API 37），运行 `pnpm native:android` 构建 `.artifacts/native/android/Fioly-Native-Preview.apk`（Jetpack Compose 花园、对话、清单、语音与原生 SQLite）。 |
| **Android（标准 Capacitor 版）** | 运行 `pnpm build && pnpm android` 构建标准 WebView 调试包（`com.valuebrand.app`）；正式未签名包使用 `node apps/mobile/build.mjs release`。 |
| **iOS（Capacitor / SwiftUI 预览版）** | 运行 `pnpm ios` 或 `pnpm native:ios`，在 Mac 上打开 [`apps/mobile/ios/Vivian.xcodeproj`](apps/mobile/ios/Vivian.xcodeproj)。[编译与签名](apps/mobile/ios/README.md) |

<details>
<summary>通过 USB 连接安卓真机联调本地服务</summary>

将 `SERIAL` 替换为 `adb devices` 输出的设备号，在调试版登录页输入 `http://127.0.0.1:4310`，重插 USB 后重新执行端口转发：

~~~sh
adb -s SERIAL install -r .artifacts/native/android/Fioly-Native-Preview.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
~~~

</details>

### 命令行工具

~~~sh
pnpm fioly status
pnpm fioly devices --demo user1
pnpm fioly groups --demo user1
pnpm fioly tools --demo user1
pnpm fioly ask "我有几个群？" --demo user1
pnpm fioly search "Node.js 官方文档" --demo user1
~~~

连接远程实例时可设置 `VIVIAN_SERVER` 与 `VIVIAN_TOKEN`。[命令行技能](.agents/skills/vivian/SKILL.md)

---

## 工程验证

~~~sh
# TypeScript、零 Hono 审计、Pi Worker 构建、Web 产物与 Vitest 单元测试
pnpm typecheck
pnpm run audit:no-hono
pnpm run build:worker
pnpm build
pnpm test

# Rust 控制面（格式、Clippy 与全部单元/集成测试）
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked

# 独立 Axum HTTP API 契约校验（冒烟测试与全量 14 套 / 375 步矩阵）
pnpm run smoke
pnpm run check:api
~~~

[完整 CI 检查](.github/workflows/ci.yml) · [服务端发布流水线（原生 musl + Docker）](.github/workflows/server-release.yml)

---

## 项目索引

- **架构与决策：** [技术架构文档](docs/ARCHITECHTURE.md) · [统一 DataSpace 与运行时 (ADR 0026)](docs/adr/0026-unified-dataspace-and-runtime-lifecycle.md) · [SQLite 决策 (ADR 0025)](docs/adr/0025-optional-postgresql.md) · [全部架构决策](docs/adr/) · [产品范围 (P8/P9)](docs/PRODUCT.md#p8-模板与版本范围) · [术语表](GLOSSARY.md)
- **审计与性能实证：** [全仓审计摘要](docs/audit-4.md) · [性能基准报告](docs/audit-4/performance.md) · [部署与真机记录](docs/audit-4/delivery.md) · [开发计划](docs/development-plan.md)
- **平台与运维：** [自托管与恢复（`fioly` systemd + Docker）](docs/self-hosting.md) · [发版流程](docs/release.md) · [原生移动计划](docs/native-mobile-plan.md) · [跨端验证](docs/client-feasibility.md) · [群聊回归](docs/group-chat.md) · [历史性能记录](docs/performance.md)
- **代理开发指南：** [AGENTS.md](AGENTS.md) · [技能目录](.agents/skills/) · [Claude 技能](.claude/skills/) · [技能版本锁](skills-lock.json)

界面使用 [UI SDK](https://ui-sdk.dev) 和 [Kubai Line 图标](https://icons.kubai.design/)。示例图片来自 Unsplash：[登录页湖景](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [社群展厅](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [许可](https://unsplash.com/license)。
