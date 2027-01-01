# Boot-Locked 端侧 SQL（DuckDB-Wasm）与类型化 Artifact / 中文 PDF 导出

为实现 Issue #7 与 Issue #8 的轻量经营数据分析闭环（权威业务库 → 授权快照 → 端侧 SQL → 可交互可导出 Artifact → 受控命令回流），本决策在零新增服务端分析集群、零 COOP/COEP 破坏与零常驻 Daemon 前提下，确立 **Boot-Locked `duckdb-eh.wasm` + Rust `arrow-ipc` + `json_serialize_sql` 安全门 + 自研类型化 Artifact / `export-kit`+`wasm-export`** 方案。[业务核心与命令网关](0027-voice-saas-core-and-zero-ddl-projection.md) · [统一文件基础设施](0029-unified-file-infrastructure-and-storage-port.md)

## 核心机制

- **Web 与 Desktop 统一采用无 COOP/COEP 的自托管 `duckdb-eh.wasm`**：
  - 按需懒加载自托管 `duckdb-eh.wasm`（6.11 MiB brotli）与 `json.duckdb_extension.wasm`（125 KiB gz），在 `crossOriginIsolated === false` 下运行于独立 Web Worker，不引入 COOP/COEP 以免破坏既有跨源嵌入与 WebView。
  - 前端显式锁定 `apache-arrow@^17.0.0`（实测与 `@duckdb/duckdb-wasm@1.33.x` 混装 `apache-arrow@21` 会静默返回 0 字节）。
  - 实测在 10k 合成业务数据下聚合查询 p95 为 **18–42 ms**（远超 #7 设定的 1,000 ms 门槛），100k 行下为 **34–75 ms**，足以覆盖 Web 与便携式 Electron 桌面端，无需破坏桌面端零 `node_modules` 打包。
- **永久启动锁定 + `arrow-ipc` 注入 + 零解析差分 AST 安全门**：
  - Worker 启动即执行 0 外网请求锁定序列：
    `SET custom_extension_repository = '<self-hosted>'` → `INSTALL json; LOAD json;` → `SET enable_external_access = false;` → `SET autoinstall_known_extensions = false;` → `SET autoload_known_extensions = false;` → `SET lock_configuration = true;`。
  - **数据交付格式选用纯 Rust `arrow-ipc`（`54.x`, `default-features = false`，仅 +21 纯 Rust crate、0 C/CMake 依赖）+ 既有 `flate2` gzip**：实测 `read_parquet` 视图在 `enable_external_access = false` 后会触发 `Permission Error`，而 `conn.insertArrowFromIPCStream()` 绕过 VFS，**在永久锁定后仍可正常注入**，同时省去 3.1 MiB `parquet.duckdb_extension.wasm` 并精确保留 `INTEGER`/`DATE` 类型（100k 行 2.24 MiB 传输、133 ms 注入）。
  - **AST 安全门复用 DuckDB 原生 C++ 解析器**：每次执行模型或用户 SQL 前先运行 `SELECT json_serialize_sql(CAST(? AS VARCHAR))`（实测 0.87 ms，30/30 攻防全通），在 Worker 外层遍历 AST 强制校验：`statements.length === 1`、仅允许 `SELECT_NODE`/`SET_OPERATION_NODE`、**0 个 `TABLE_FUNCTION`**（拦截 `read_*`/`duckdb_*`/`glob`/`range` 与隐式 URL 扫描）、所有 `BASE_TABLE` 与函数严格在白名单内，彻底堵死仅靠引擎锁定仍会放行的 `SELECT 1; DROP TABLE ...`、`DELETE` 与 `ATTACH ':memory:'`。
  - **强终止取消包装**：实测单线程无 COI Worker 中 `conn.cancelSent()` 会因同步 Wasm 阻塞事件循环而假死，且 `worker.terminate()` 后原 `conn.query()` Promise 永不 settle。客户端封装层必须以 `AbortController` + 默认 30s 超时竞态包裹查询，取消/超时时显式 `reject`、立即 `worker.terminate()`（0 ms 释放）并按需重建 Worker。
- **Mobile 分层与分析回流边界**：
  - Mobile 首版以原生界面承载轻量统计卡/过滤、已生成授权报告查看与原生分享；重 SQL 通过既有设备协议显式委派至用户指定的在线 Desktop（仅传最小授权 Dataset/SQL，回传小结果与回执）。
  - 任何分析结果若需创建跟进/任务/业务更新，只能生成结构化 Command Proposal 回流 `CommandGateway` 与 CSCAP 审批，严禁 SQL 直接写回业务库。
- **类型化 Artifact 渲染器 + 精准复用 `@openartifactsai/export-kit` & `wasm-export`**：
  - SQL Agent 产出强类型 `ChartReportSpec`（`table | bar | line | pie | metric`，附带 `datasetRefs`、口径、时区、水位、截断标记与 `resultDigest`），由 Fioly Air + `@ui-sdk` 组件确定性渲染并沿用既有 `ArtifactRef` 与沙箱 CSP。
  - 导出体系：防公式注入 CSV、零脚本静态 HTML、按需 `exceljs`（MIT）XLSX，以及直接复用/锁定适配 **`@openartifactsai/export-kit@0.43.4` + `@openartifactsai/wasm-export@0.43.4`**（Apache-2.0，合计 ~638 KB，0 框架冲突），实测 **61.98 ms 生成带不可见 `Identity-H` `/ToUnicode` 文本层的可搜索/可复制中文 PDF-1.7**（报表容器选用 TTF 或系统字体回退以规避 `font-subset.ts` 跳过 `.ttc`/WOFF2 的限制）。

## 考虑过的方案

- **使用第三方 JS SQL 解析器（如 `node-sql-parser`）**：实测 `node-sql-parser@5.4.0` 误杀 3/6 合法 DuckDB 语法（`QUALIFY`、`EXCLUDE`、`GROUP BY ALL`），同时将 `SELECT * FROM 'http://...'` 与 `read_csv_auto(...)` 放行为普通 `select`；DuckDB 自带 `json_serialize_sql` 零解析差分完胜。
- **Desktop 默认打包原生 `@duckdb/node-api` / DuckDB CLI / Rust `duckdb` crate**：`@duckdb/node-api` 每平台解包体积 64–97 MiB，破坏便携零 `node_modules` Electron 打包并增加跨 OS 签名与自定义 OS 沙箱维护成本；仅在真实业务突破 50 万行后立项。
- **MVP 阶段引入 DuckLake**：虽已验证 `ducklake.duckdb_extension.wasm` 可在 Wasm 运行，但其要求开放 VFS/外部访问且 Wasm 侧无 `postgres_scanner`，普通企业经营分析用授权快照 + Manifest 已完全足够；推迟至 Phase 6 按时间旅行/多端分析写回需求立项。
- **嵌入 Open Artifacts `data-editor` 或捆绑 `@openartifactsai/cli` Daemon（119 MB）**：`data-editor` 强耦合后台宿主机 `connectHost(['db','mcp',...])` 且经 `editor-kit` 引入 **MPL-2.0 `mediabunny`**；Daemon 在 Windows 下存在 `0o600` 权限失效与 Electron 宿主未实测风险，明确否决，仅作为外部可选工具（Level-1 MCP）。

## 代价与取舍

前端需自托管约 6.2 MiB（brotli）DuckDB-Wasm 与 `json` 扩展静态资源（仅在进入分析页时懒加载，不影响聊天首屏），并在取消长查询时通过重建 Worker 承担约 560 ms 的热恢复延迟。该取舍换来了零后端分析集群成本、全端一致的零解析差分 SQL 沙箱、100k 行毫秒级本地聚合与可控的中文 PDF 报告导出能力。
