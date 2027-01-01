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
  <strong>Rust/Axum 控制面 · 私有 Node/Hono AI 运行时 · 内嵌 SQLite WAL · 内置 SSE · 覆盖 Web / 桌面 / Android / iOS</strong>
</p>

<p align="center">
  <a href="#为什么选择-fioly">为什么选择 Fioly</a> ·
  <a href="#架构设计">架构设计</a> ·
  <a href="#性能测试">性能测试</a> ·
  <a href="#下载与升级">下载 v0.7.0</a> ·
  <a href="#本地运行">本地运行</a> ·
  <a href="#部署与定制">自托管与定制</a> ·
  <a href="https://github.com/CaiZongyuan/value-brand/generate">使用此模板</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/fioly-zh-dark.webp" />
  <img src="docs/images/fioly-zh-light.webp" width="100%" alt="Fioly 演示界面，Fio 的时光花园、最近话题和一项待确认事项" />
</picture>

你可以在手机上让个人助手 **Fio** 规划京都五日行，一键把回复保存为离线行李清单或交互式旅行账本；回到电脑接着聊；在群里邀请朋友和专属活动助手一起查票、投票；或者直接基于同一套模板换标部署属于你自己的 AI 产品。

> **发行版与 `main` 说明**：下文安装包链接指向当前最新正式标签 `v0.7.0`。Rust/Axum 混合控制面、内置 SSE 默认通道、Android Jetpack Compose / iOS SwiftUI 原生预览及以下基准测试结果均已落地 `main` 分支，完整工程验证见[全仓审计报告](docs/audit-4.md)。

---

## 为什么选择 Fioly

市面上的自托管 AI 工具要么只是单页聊天壳，要么动辄依赖 Redis、PostgreSQL、独立消息队列和数 GB 内存。**Fioly / Value Brand** 专为“单台轻量主机长期稳定运行 + 私有数据留在用户设备”而设计：

| 核心优势 | 你能直接获得什么 |
| --- | --- |
| **整套部署仅 ~116 MiB 内存，零外部数据库与消息中间件** | 内嵌 **SQLite WAL** + 内置 **SSE** 直接取代 Centrifugo、Redis 和独立数据库。开启同机 Caddy HTTPS 的完整社群栈在 10 RPS 稳态下仅占 **115.8 MiB 内存**、**1.85% 单核 CPU**，较 `v0.7.0` **下降 42.4%**。 |
| **核心消息与数据不随 AI 运行时波动** | **Rust/Axum** 直接在 SQLite WAL 上承接登录、同步、SSE 推送、真人私聊/群聊、本地附件与协作清单。即便私有 Node AI 进程重启或停用模型，用户仍可正常登录、聊天和编辑清单。 |
| **对话直接长出可离线使用的本地应用** | 在对话里生成清单、记账本或完整的多文件 React/TSX 轻应用，原位试用后一键保存并继承试用数据，**完全离线运行且日常零服务端成本**；按需开启 7 天链接分享、实时协作空间或个人多端同步。 |
| **跨设备执行与本机隐私审批** | 网页搜索、只读 MCP（令牌仅存本机内存）、设备日历、电脑本地文件与健康摘要均在**获准的用户设备**上执行，无需把个人密钥和私有资料交给第三方云端。 |
| **人机同群，权限与预算边界清晰** | 助手在真人日常聊天中保持静默，仅在结构化 `@提及` 或直接回复时唤醒；成员进出群严格按可见窗口隔离历史；个人、社群公共与运营模型预算分账管理。 |
| **端侧语音与低功耗克制界面** | 支持离线 TinyASR 听写与 Android 端侧 Q8 NeuTTS Mini 1 语音合成（重复句流式起播 **821 ms**）；交互式自然光花园静置 20 秒自动暂停（**空闲 CPU 0.04%**）并支持减少动效。 |
| **开箱即用的白标模板** | 既可用 `MODULES=community` 跑完整 Fioly 社群套件，也可用 `MODULES=empty` + `VALUE_BRAND_PRODUCT=blank` 快速定制自己的多端产品，配套单命令 Docker 安装、预检、备份与自动回滚。 |

---

## 架构设计

Fioly 围绕三条工程原则重构了后端与移动端架构：**（1）高并发、低延迟的核心读写与实时推送由 Rust 控制面直连 SQLite WAL 承担；（2）AI 编排、多渠道模型调度与领域插件隔离在私有回环 Node/Hono 进程中；（3）涉及用户隐私或外部网络的设备工具留在获准客户端执行**（[ADR 0019](docs/adr/0019-axum-control-plane.md) · [ADR 0023](docs/adr/0023-client-tools.md) · [ADR 0025](docs/adr/0025-optional-postgresql.md)）。

```mermaid
flowchart LR
  subgraph Clients["多端客户端（共享 TS 核心 + 原生壳）"]
    Web["Web 端（React 19 + Worker + IndexedDB）"]
    Desktop["Electron 桌面端（独立 Utility 进程 + 本地 SQLite）"]
    Mobile["Android / iOS（Capacitor + Compose / SwiftUI 原生预览）"]
    Guard["社群值守电脑（管理员配对设备）"]
  end

  subgraph Server["单机服务端实例（端口 4310）"]
    Axum["Rust / Axum 控制面（认证、同步、内置 SSE、真人消息、协作空间、本地附件）"]
    Node["私有回环 Node / Hono 进程（Pi Durable、多渠道模型、排期、S3、社群模块）"]
    SQLite[("内嵌 SQLite WAL（app.sqlite + Pi 状态 + 本地卷）")]
  end

  subgraph Optional["可选外部服务（按需启用）"]
    Models["OpenAI / Anthropic 多渠道直连"]
    NewAPI["New API 网关（可选）"]
    S3["RustFS / S3 对象存储（可选）"]
  end

  Clients -->|"HTTPS + 内置 SSE"| Axum
  Axum <-->|"直连 WAL 读写"| SQLite
  Axum <-->|"回环代理 + 崩溃自拉起"| Node
  Node <-->|"初始化、AI 与计量账本"| SQLite
  Node --> Models
  Node -.-> NewAPI
  Node -.-> S3
```

### 各层职责与故障隔离

| 层级 | 技术栈 | 核心职责 | 容错与回退边界 |
| --- | --- | --- | --- |
| **Rust 控制面**（[`crates/control-plane`](crates/control-plane/)） | Rust 2024、Axum 0.8、Tokio、内置 `rusqlite` | 登录/登出、邀请注册、`/api/me`、`/api/sync`、内置 SSE（`/api/realtime/events`）、`/api/health` 与 `/api/ready`、真人私聊/群聊、已读回执、协作轻应用空间（CAS）、本地附件读写 | 私有 Node 崩溃时仍可持续处理真人通信、同步与协作清单，并以 1–30 秒退避自动拉起 Node；设置 `VALUE_BRAND_SPACE_WRITER=hono` 可在同库无损回切单进程 Hono。 |
| **AI 与领域运行时**（`apps/server`、`packages/`、`modules/`） | Node.js 24、Hono 5、Better Auth、Pi Durable / Pi AI | 数据库迁移与引导、Web 静态资源、人机混合群写入、Pi Agent 循环、多渠道直连与可选 New API 结算、持续计划调度、S3/RustFS 存储、社群业务模块（`modules/community`） | 容器 `--instance` 模式下仅监听本机临时回环端口，不直接对外暴露。 |
| **数据存储**（[ADR 0025](docs/adr/0025-optional-postgresql.md)） | **SQLite WAL**（默认）+ 可选 S3/RustFS | 单文件 ACID 事务（`BEGIN IMMEDIATE`）、Pi 执行状态、附件索引与本地卷 | 经与本地 PostgreSQL 17 隔离原型对测后明确拍板**继续使用 SQLite WAL**，暂缓引入 PostgreSQL，以保持单机零额外持久服务和更低运维成本。 |
| **实时推送**（[ADR 0021](docs/adr/0021-independent-instance.md)） | **内置 SSE**（默认） | 仅推送极简 `{seq}` 变更提示与 ~15 秒心跳，客户端凭游标按权限增量拉取（`GET /api/sync?after=...`） | 无活跃连接时自动停采；旧镜像（如 `v0.7.0`）或显式 `--centrifugo` 时自动启用兼容 WebSocket 通道，共享同一持久化游标。 |
| **沙箱轻应用与设备工具**（[ADR 0017](docs/adr/0017-widget-runtime.md)、[ADR 0020](docs/adr/0020-app-contract-and-renderers.md)、[ADR 0023](docs/adr/0023-client-tools.md)） | QuickJS WASM、`esbuild-wasm`、Web Worker / Utility 进程 | HTML 轻应用（128 KiB 源码 / 64 KiB 状态 / 8 MiB 堆 / 200 ms 超时）、多文件 React/TSX 项目（最多 48 文件，不透明来源 `iframe` 或无桥接移动 WebView 隔离）、本机搜索、只读 HTTP MCP、日历/文件/健康预览 | 轻应用日常使用**零服务端计算、存储与模型费用**；所有私有设备数据均需原设备预览并逐项确认。 |
| **移动端原生层**（[ADR 0018](docs/adr/0018-native-mobile.md)） | Capacitor 9.2 + Android Jetpack Compose / iOS SwiftUI | 正式渠道使用 Capacitor WebView + 原生安全凭据（Keystore/Keychain）、原生语音 JNI NeuTTS、日历与健康桥接；**原生预览版**（`VITE_NATIVE_CHAT=1`）已用 Compose / SwiftUI 实现花园首页、对话、输入栏、清单、语音通话与导航，并配合原生 SQLite 保存草稿与游标 | 四端共享认证、游标同步与应用契约（`packages/contracts`）。 |

延伸阅读：[运行拓扑与路由归属](docs/audit-4/architecture.md) · [技术架构文档](docs/ARCHITECHTURE.md) · [全部架构决策 (ADR)](docs/adr/)

---

## 性能测试

以下服务端数据均为**同机配对、可复现的实测结果**，来自 [Audit-4 性能报告](docs/audit-4/performance.md) 与 [466 项原始指标 CSV](docs/audit-4/measurements.csv)（Docker Desktop / WSL2 Linux x86_64、Intel i7-12700H、NVMe、4 vCPU / 4 GiB 配额、87 个独立全新数据卷、587,490 次计时请求，除注明外均为 3 轮中位数），客户端首包数据为当前 `main` 分支实测。

### 1. 整栈对比：`v0.7.0`（Hono + Centrifugo）vs. 重构版 `main`（Axum + Node + SSE）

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

### 2. 客户端、界面与端侧语音实测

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

准备 **Node.js 24.18+** 和 **pnpm 11**（若需本地运行 Rust 控制面，另备 [huacnlee/cargo](https://huacnlee.github.io/cargo/) 或标准 Cargo）。在仓库根目录执行：

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
pnpm build
pnpm dev
~~~

打开 [http://127.0.0.1:4310](http://127.0.0.1:4310)，点「用户一」填入开发账号后登录。发消息即可看到开发回显；未配模型时也可直接体验「应用 → 新建清单」，或另开浏览器配置文件登录「用户二」体验邀请与群聊。[开发账号](docs/connection-and-auth.md#开发阶段用邮箱和密码)

初始化脚本首次运行会生成 `.env`，再次运行保留已有配置。本地 `pnpm dev` 在单进程内提供 Web、API 与 SSE，数据存于 `.data/app.sqlite`。如需本地运行 Rust/Axum 控制面，可执行 `cargo build --locked` 后启动 `value-brand-control --instance`（或设置 `VALUE_BRAND_SPACE_WRITER=rust`）。测试旧版 WebSocket 时，可用 `node scripts/setup.mjs --centrifugo` 并启动 `docker compose up -d realtime`。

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

在具备 Docker 与 HTTPS 的 Linux amd64 主机上，于仓库根目录执行：

~~~sh
bash deploy/vivian.sh install        # 安装最新稳定版（镜像支持时默认内置 SSE）
bash deploy/vivian.sh install v0.7.0 # 安装指定版本（v0.7.0 自动启用 Centrifugo）
bash deploy/vivian.sh update         # 升级并沿用原通道，异常自动回滚
~~~

按提示输入站点 HTTPS 地址（支持域名或 `TRUSTED_ORIGINS` 直连 IP）和首位管理员账号。部署脚本会先探测镜像能力、校验新配置，启动异常时自动回退且不影响原容器。[自托管与恢复](docs/self-hosting.md) · [服务端镜像](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)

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
# TypeScript、Web 构建与 Vitest 单元测试
pnpm typecheck
pnpm build
pnpm test

# Rust 控制面（格式、Clippy 与全部测试）
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked

# Hono CLI 与 Rust/Hono 跨进程一致性检查
pnpm exec hono --help
pnpm exec hono request /api/health --trace
pnpm smoke
node scripts/check-api.mjs
pnpm exec tsx tests/compat/instance.ts
~~~

设置 `CENTRIFUGO_TEST_DOCKER=1` 可运行旧版 Centrifugo 实时容器测试。[完整 CI 检查](.github/workflows/ci.yml) · [Hono CLI](https://hono.dev/docs/agents/cli)

---

## 项目索引

- **审计与性能实证：** [全仓审计摘要](docs/audit-4.md) · [运行拓扑与路由](docs/audit-4/architecture.md) · [性能基准报告](docs/audit-4/performance.md) · [部署与真机记录](docs/audit-4/delivery.md) · [SQLite 决策 (ADR 0025)](docs/adr/0025-optional-postgresql.md)
- **产品与架构文档：** [产品范围 (P8/P9)](docs/PRODUCT.md#p8-模板与版本范围) · [技术架构](docs/ARCHITECHTURE.md) · [全部架构决策](docs/adr/) · [术语表](GLOSSARY.md) · [开发计划](docs/development-plan.md)
- **平台与运维：** [自托管与恢复](docs/self-hosting.md) · [发版流程](docs/release.md) · [原生移动计划](docs/native-mobile-plan.md) · [跨端验证](docs/client-feasibility.md) · [群聊回归](docs/group-chat.md) · [历史性能记录](docs/performance.md)
- **代理开发指南：** [AGENTS.md](AGENTS.md) · [技能目录](.agents/skills/) · [Claude 技能](.claude/skills/) · [技能版本锁](skills-lock.json)

界面使用 [UI SDK](https://ui-sdk.dev) 和 [Kubai Line 图标](https://icons.kubai.design/)。示例图片来自 Unsplash：[登录页湖景](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [社群展厅](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [许可](https://unsplash.com/license)。
