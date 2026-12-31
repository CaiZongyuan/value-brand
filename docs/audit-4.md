# Fioly 全仓审计 · 2027-01-01

**发布判断：可继续集成测试，暂缓正式发布。** 产品代码为 `66f38a01b5bb460bf082668e38597f30b8c2f691`。独立 QA 在同一提交复核，后续提交仅收录测量工具、样本及验收文档。[独立结果](audit-4/independent-qa.md) · [覆盖清单](audit-4/coverage.md) · [故障台账与回退](audit-4/ledger.md)

1. **升级和数据保护。** 专用 Android 16 模拟器上，Vivian 0.6.2 覆盖至 Fioly、换号换实例、退回旧调试包再升到本轮，原登录、助手自定名、草稿、历史和通知授权可接续。原生预览的旅行账本在断网重启及覆盖安装后仍保留两笔共 80 元、每人 40 元。修复了已发附件被回收、旧页面覆盖数据、过期设备审批和记忆撤回竞态。正式签名升级、iOS 真机和实际扣费上界仍缺证据。[设备记录](audit-4/delivery.md) · [账本](audit-4/ledger-upgraded.png)
2. **整套资源。** 社群、本机 Caddy HTTPS、每秒 10 次读取，v0.7.0 → 开工主线 → 集成版的稳态工作集为 201.19 → 117.35 → 115.83 MiB。累计下降 42.4%，本轮新增 1.3%。同条件读取 P95 为 5.094 → 2.809 → 2.771 ms；发送 8.205 → 5.123 → 5.398 ms，本轮慢 5.4%。名单读取从 1,001 次全表扫描降到 1 次。千连补拉通过，持续容量和用户人数仍需要业务负载模型。[性能、波动与复跑](audit-4/performance.md) · [逐项对照](audit-4/measurements.csv)
3. **部署与数据库。** 旧稳定镜像缺 SSE 导致默认安装失败，现可自动选择 Centrifugo。新镜像默认 SSE，错误配置在停机前拦截。缓存候选镜像双模板各 3 次，最慢 57.14 秒完成两账号互发与补拉。SQLite 与 PostgreSQL 隔离原型均通过并发、撤权、恢复和租约竞争。优先保留 SQLite WAL，已有数据库团队先评估外接试点，独立处理多副本排他问题。[安装与恢复](audit-4/delivery.md) · [ADR 0025](adr/0025-optional-postgresql.md)

## 仍需拍板

- **额度承诺。** 建议先按平台已知用量和预留做准入，网关余额与上游实扣另列。若要求零透支，须有供应商端可强制执行的单次上界和未知费用冻结规则，会降低可用性。余额 1 Quota 直测网关两笔并发至 −9，Fioly 同余额主对话样本被网关拒绝。真实账单和跨版本网关回滚待验。
- **数据库范围。** 建议暂缓正式引入 PostgreSQL。可选外接优先服务已有备份和恢复能力的团队。随包代管会增加第二套持久服务、版本维护与恢复矩阵。原型与正式业务库隔离。
- **发行范围。** 建议保留现有安装身份及旧通道，先完成更高版本号、同证书和物理设备的覆盖验收。现有 0.7.0 用户不能通过同版本号完成升级。独立 iOS 派生包需要新的安装标识。各单按原条件保持开放。[#1、#2、#3 逐项判断](audit-4/gates.md) · [运行拓扑与品牌](audit-4/architecture.md)

## 最终复验

| 环境 | 命令与结果 |
| --- | --- |
| Windows x64、Node 24.18.0、pnpm 11.22.0 | `pnpm install --offline --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`pnpm package:desktop`、`node --test scripts/release/*.test.mjs` 均退出 0，发版脚本 10/10。Vite 提示部分动态导入也被静态引用 |
| 集成回归 | 设 `CENTRIFUGO_TEST_DOCKER=1` 和 `TEST_NPM_REGISTRY=1`。`pnpm exec vitest run --maxWorkers=2` 一次 UI 等待超时，1,735 通过、6 跳过、1 失败，退出 1。`--maxWorkers=1` 全量复跑退出 0，1,736 通过、6 跳过。跳过 macOS 五组与 RustFS 一项，分别在 Linux 做 Swift 逻辑与 RustFS 隔离补测 |
| Rust 与 Hono | huacnlee/cargo 0.103.0-6，cargo 1.102.0。`cargo fmt --all --check`、`cargo build --locked`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked` 均退出 0，37/37。`pnpm exec hono --help` 后执行 `node scripts/check-api.mjs`，Rust 写入模式 14 组 375 步，退出 0。`node --import tsx packages/new-api/tests/probe.mjs` 真实网关加模拟上游通过 |
| 跨进程与部署 | `pnpm exec tsx tests/compat/<场景>.ts` 依次运行 compare、auth-http、registration、message-http、files-http、family、instance，7/7 退出 0，59 项快照一致。前一批 Windows 文件互通遇到一次 ECONNABORTED，完整重试通过。Linux 真实杀掉私有 Node 后核心读写和重放通过。最终镜像 `sha256:67072956e7082885617091b511363a321208aeb56375b7298be41389bdcad882`。两组 `deploy/test.sh` 和双库实验退出 0 |
| 移动端与交互 | 标准、原生预览、ARM64 Linux 三种 Android 调试构建及 JVM、签名通过，lint 0 错误 5 警告。`pnpm native:ios`、Swift 解析与五组逻辑通过。独立 QA 另复验同名助手、撤回、重邀、迟到结果、控件名称及键盘取消。实机性能、正式签名和公网代理仍需补证 |

[GitHub 任务书](https://github.com/CaiZongyuan/value-brand/issues/4) · [P8/P9](PRODUCT.md#p8-模板与版本范围) · [集成登记](development-plan.md#验收记录)
