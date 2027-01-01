# 单一 Rust/Axum 控制面接管全量服务端，按需临时 Pi Worker 仅做模型适配

Value Brand 服务实例收敛为**单一 Rust/Axum 控制面（No-Hono）**，全面承载认证、授权、消息与群聊、统一数据空间、模型渠道与计量、单唤醒调度、本地/S3 附件、Web 静态资源与内置 SSE；退役 Hono 业务层与常驻 Node 工作进程。SQLite 迁移与表结构演化唯一归属 Rust 控制面，并遵循 [ADR 0025](0025-optional-postgresql.md) 以同机 SQLite WAL 为唯一业务数据库。[独立部署](0021-independent-instance.md) · [客户端工具](0023-client-tools.md) · [统一数据空间](0026-unified-dataspace-and-runtime-lifecycle.md)

## 核心架构决策

- **Rust 权威 SQLite 迁移**：所有业务表 DDL、版本登记与启动独占迁移锁集中由 `crates/control-plane` 维护，消除 TypeScript/Hono 与 Rust 双套迁移漂移风险。
- **1 专职 SQLite Writer Actor + N 只读 WAL 连接池**：在多线程 Tokio 上，全部写事务经单一专职 Writer Actor 串行提交，固定配置 `journal_mode=WAL`、`synchronous=NORMAL` 与 `wal_autocheckpoint=0`，并由独立后台任务按 WAL 页阈值与空闲窗口执行异步 `PASSIVE` 检查点，消除多连接写锁竞争与检查点阻塞；读请求由 N 连接只读 WAL 池（`query_only=ON`）并发服务。
- **按需临时 Pi Worker 与帧化 stdio IPC**：`apps/runtime-worker` 仅在需要服务端模型轮次适配或纯服务端编排时按需拉起，**空闲 60 秒自动缩容归零（scale-to-zero）**。Axum 与 Worker 间采用 **stdio 上的 4 字节大端长度前缀帧化 JSON-RPC** 通信，隔离日志输出与协议帧。Worker **零业务库访问权**（不得直接打开 `app.sqlite`），外部工具继续完全由客户端与社群执行设备运行（[ADR 0023](0023-client-tools.md) · [ADR 0024](0024-community-execution.md)）。
- **默认运行时与 Bun 评估门禁**：默认通过 Node 24 执行 esbuild 压缩单文件产物 `dist/pi-worker.min.mjs`，并保留 `PI_WORKER_RUNTIME=node|bun|binary` 运行时插槽。Bun 或独立编译二进制仅在通过统一评估门禁（冷启动延迟、空闲与峰值 RSS、帧化 stdio 长流稳定性、容器多架构兼容及 Pi AI 供应商协议全量回归）后，才可切换为默认运行时。

## No-Hono 退役完成条件

1. 全部服务端路由（认证与邀请、消息与群聊、统一数据空间、模型渠道与结算、单唤醒 `durable_jobs` 调度与设备派发、附件与静态资源、管理面板与社群模块）由 `crates/control-plane` 独立实现，并通过全量契约回放、撤权、幂等去重与故障恢复回归。
2. 零 Pi Worker 存活时，实例仍完整可用：新旧账号登录、真人消息、SSE 补拉、数据空间读写、普通应用操作与账号管理全部通过验证。
3. 移除生产镜像与默认启动链中的 `apps/server` Hono 依赖及常驻 Node 进程，验证冷启动升级、备份恢复与资源预算达标。

## 代价与取舍

维持 Rust 控制面与 TypeScript Pi AI 适配层需要共同维护一份严格的帧化 JSON-RPC 契约与故障回放样例，但换取了核心业务与模型 SDK 故障隔离、休眠期零 Node 常驻内存、可预测的 SQLite 写入尾延迟，以及不重写多供应商 LLM 协议栈的工程效率。[任务恢复](../ARCHITECHTURE.md#a7-持续任务与恢复)
