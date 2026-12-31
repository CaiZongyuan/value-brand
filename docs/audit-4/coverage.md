# #4 全仓覆盖与责任表

2027-01-01。以 Git 索引作为文件全集，检查粒度是模块和端到端行为。资源核对归属、引用和打包去向，历史资料检查生效范围，测试与脚本核对其实际覆盖的入口。逐文件映射可以在干净集成提交执行 `node tests/benchmark/inventory.mjs > inventory.tsv` 生成。程序对照 `git ls-files -z` 和 `git ls-tree -r --name-only -z HEAD`，选择最长匹配路径，遇到缺失、重复或空的分工即失败。TSV 在仓库外保存即可。[检查程序](../../tests/benchmark/inventory.mjs)

## 起点与人员

- 开工时 `main`、`origin/main` 和 `FETCH_HEAD` 均为 `2aa7c720f003bf43e46896a583a34131e19d2bb7`，1,176 个文件。远端 `https://github.com/CaiZongyuan/value-brand.git`。`bb8a40ff9435ca3a04bf11ce4b102e07cc3e6f22` 到这个提交只有六份文档差异。性能旧版 `v0.7.0` 指向 `3ee856525af14c97cb934cf09b4124045a1271ef`，旧品牌对照为 `v0.6.2` 的 `3ab4c50c691c871e4e22a0d0242abac4ba4f0e7e`。
- 原目录 `integration/apps-conversations-20270101` 位于 `44eaa954228f0e4f40d13088cac63b7c337b6649`，领先 12 个提交。首次状态为 29 个修改、5 个未跟踪，涉及应用、聊天、同步和服务器装配，随后仍有写入。已有六棵树分别为运行时选择 `98bf5e6`、首次保存 `a1a7946`、跨端回归 `8366aab`、工程卡片 `4d06c37`、集成补缺 `0c4f82d`、意图识别 `a06ff4f`。本轮 PM 使用 `.worktrees/fioly-audit-4` 的 `audit/fioly-4`。
- 期间原目录完成集成，远端主线推进到 `a7c571533745c150b1377a1ba3a3bd87e4ffc4f1`，1,187 个文件。PM 快进吸收 69 个变化文件，复核 P8、A2 的试用持久化和同步范围新约定。慢消息正文会话复核已随 `0c4f82d` 进入主线。以该实现解决 `a014c71` 的重复部分，并保留旧页退出、邀请和重试保护。
- 首轮由不同审查者负责 Rust、Android、iOS、计量、设备、应用、品牌与发行、数据与性能、首装，以及从用户入口反查遗漏。第二轮按互斥写域派独立分支，父提交依开工先后为 `2aa7c72`、`8988a78`、`bc7e9c7` 或 `a7c5715`。PM 复核改动后保留各子提交合入。复核人员独立于修复者。首装另有两名未参与部署实现的测试者。
- 首次 QA 使用 `c48758da412f95c6d426ed4cb1fd778efbe0f018`，1,220 个文件。最终产品代码 `66f38a01b5bb460bf082668e38597f30b8c2f691` 有 1,258 个跟踪文件。后续测量和报告也在下表范围内。验收以 [P8、P9](../PRODUCT.md#p8-模板与版本范围) 和 [A1–A8](../ARCHITECHTURE.md) 为准，细项见[故障台账](ledger.md)和[原单逐项判断](gates.md)。

## 文件覆盖

最终交付额外收录复跑代码、文档和脱敏数据，合计 1,314 个跟踪文件，64 个路径范围。`pnpm exec hono routes apps/server/index.ts` 导出的社群 148 项和空白 109 项（含通配项）已对照实际服务分派。[逐路由归属](routes.csv)

| 范围 | 责任人 / 独立复核 | 执行方式 | 结果或证据 |
| --- | --- | --- | --- |
| `.agents`, `.claude`, `skills-lock.json` | PM / 发行 | 规则镜像、上游许可证、入口引用 | 两棵树 128 和 126 项，前者另含两份许可。按项目规则使用 UI SDK 与 Hono |
| `AGENTS.md`, `GLOSSARY.md`, `docs` | PM / 逆向 | 产品用语、ADR、旧提案与新契约 | 生产写入权和候选方案见[拓扑](architecture.md)，历史结果标明旧基线 |
| `README.md`, `README.zh-CN.md`, `deploy` | 部署 / 盲测与复跑 | 正式镜像、升级、重入、损坏备份 | DEP-01、02，`deploy/test.sh` |
| `.dockerignore`, `Dockerfile`, `compose.yaml`, `infra/centrifugo` | 部署 / 性能 | 构建、镜像入口、旧通道与服务成本 | 镜像实际 Cmd 为 `value-brand-control --instance`，用户 node，见[性能](performance.md) |
| `.github`, `scripts` | 发行 / PM | 发布脚本、签名校验、CI 命令回放 | CI-01，发布脚本 10 项，远端构建待验 |
| `.gitignore`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `vitest.config.ts` | PM / QA | 冻结依赖、工作区边界、类型和 Vitest 选集 | Node 24.18.0、pnpm 11.22.0，构建缓存隔离 |
| `Cargo.toml`, `Cargo.lock`, `crates/control-plane` | Rust / PM | 锁定构建、Clippy、真实 HTTP 和锁等待 | RS-01，37 项 Rust，59 项只读对照 |
| `products`, `packages/updates` | 品牌 / 原生 | 对照 v0.6.2、v0.7.0、输出清单、二进制 | BR-01、02，[兼容表](architecture.md#品牌与安装身份) |
| `src`, `apps/server` | Rust / 逆向 | 路由、工作进程、故障回切和部署 | AUTH-01、RS-02，开发 Hono CLI 独立临时库 |
| `apps/web`, `packages/directory` | Web / 逆向 | 真实组件与 UI SDK 控件、重连、权限 | WEB-01、02、SYNC-01 |
| `apps/desktop` | 桌面 / 品牌 | 主进程、预加载和 Worker、便携包 | `resources/app/package.json` 的入口为 `main.cjs`，升级签名待验 |
| `apps/mobile` | 双端 / 逆向 | Capacitor、导航、会话与推送桥 | MOB-01、02，共享层负责验证和响应隔离 |
| `apps/mobile/android` | Android / QA | Kotlin、Compose、Manifest、APK、JVM、lint | 原生预览和 ARM64 限制见[移动边界](architecture.md#移动端与原生边界) |
| `apps/mobile/ios` | iOS / Android | Swift 语法和五组逻辑、身份、签名工程 | MOB-02、BR-01，缺 macOS 和真机 |
| `modules/community` | 社群 / 设备 | 预约、投票、活动、成员授权 | DEV-03，预约被取消后拒绝，已完成票据可重放 |
| `packages/auth`, `packages/membership` | 身份 / 计量 | Cookie、Bearer、单端注销、邀请、续期 | AUTH-01、BILL-01 |
| `packages/files`, `packages/health` | 数据 / Rust | 过期清理、传输、缓存、授权取消 | FILE-01、02，RustFS 隔离测试通过，真机健康授权待验 |
| `packages/messaging`, `packages/personal` | 消息 / 记忆 | 成员可见区间、忘记、定时恢复 | MSG-01、MEM-01、PERF-01，另见群聊矩阵 |
| `packages/client-runtime`, `packages/contracts` | 通信 / 双端 | 补拉、重试、晚到响应、契约差异 | SYNC-01、02，MOB-01，跨语言共同样本数量仍有限 |
| `packages/companion`, `packages/ui`, `packages/agent-ui` | Web / 原生 | 预设、宠物、授权和用量展示、可操作名称 | 组件与构建通过，物理读屏、耗电和键盘待验 |
| `packages/agent`, `packages/model-gateway`, `packages/new-api` | 计量 / 恢复 | 预留、撤权、模型中断、固定网关 | BILL-01 至 03，[网关实测](../../packages/new-api/README.md#验证记录) |
| `packages/devices`, `packages/device-client`, `packages/device-ui`, `packages/device-runtime` | 工具 / 逆向 | 设备租约、审批、网络源、本机 Worker | DEV-01 至 03，回环网络计数和离线重连 |
| `packages/light-apps` | 应用 / QA | 清单、分享、协作、撤销、成员重入 | 家庭 CAS、回执和隔离原型，[预算](../../tests/list-budget/README.md) |
| `packages/light-apps/widgets`, `packages/light-apps/projects` | 应用 / Android | 记账、首次保存、旧页覆盖、嵌套数据 | APP-01、02，旧插件结果隔离 |
| `packages/light-apps/watches` | 设备 / 应用 | 查价租约、过期、提醒次数 | DEV-02，另测失联重启和授权变化 |
| `tests` | QA / PM | Hono 全部批次、共享输入、审计脚本 | [集成结果](../audit-4.md)，吞吐与失败样本见性能附录 |
| `tests/compat` | Rust / QA | 真实进程互通、数据库与重启 | 7 个脚本，包含 59 项读取回放 |
| `tests/benchmark`, `tests/benchmark-flows` | 性能 / PM | 三时间线、TLS、长连接、文件和任务 | [指标及复跑](performance.md) |
| `tests/list-budget`, `tests/optional-stack` | 性能 / 数据 | 千份清单及可选组件配对 | 空闲预算通过，写入有超标样本 |
| `tests/storage-audit` | 存储 / PM | 两库同一事务与故障样例 | [ADR 0025](../adr/0025-optional-postgresql.md) |

## 工程扫描

在 `c48758d` 上，对 apps、modules、packages、src、products、scripts 的非测试 JS/TS 源用已锁定的 esbuild 去除类型，仅连接可解析的本地静态导入与 require。393 个模块、1,383 条边，深度优先遍历未发现回边。动态 import、字符串插件名、Swift/Kotlin 注册和 CSS 导入另查。Vite 仍报告 `runner.ts` 有静态和动态两种引用，延迟加载尚不能拆出这一块。`Workspace.tsx` 1,079 行，`ChatController.swift` 675 行，`Chat.tsx` 630 行，优先按会话恢复与权限归属拆分。`projects/examples.ts` 763 行，主要是示例资源。

静态依赖图中缺失的 Capacitor 平台包、UI SDK 样式、MCP SDK、tsx 分别可追到构建脚本、CSS、动态加载和生产启动。Pi Schema 需要结合类型及 Pi 版本关系复核。缓存、node_modules、Rust target、APK、桌面输出与镜像按最终产物抽查。外部 OpenMinis 仅取固定提交的依赖，审计范围为本仓库的选取与验证逻辑。历史演练与第三方实现按引用检查。
