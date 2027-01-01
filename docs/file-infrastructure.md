# 统一文件基础设施、知识库与本地分析指南 / Unified File Infrastructure, KB & Client Analytics

本文档整合 Fioly / Value Brand 的端到端文件架构：聊天附件到 Agent 主链路、统一流式 `StoragePort`、断点续传、纯 Rust SQLite FTS5 中文知识库、Boot-Locked DuckDB-Wasm 本地分析与报告导出，以及跨端能力降级矩阵。

架构依据：[ADR 0029 统一文件基础设施与 StoragePort](adr/0029-unified-file-infrastructure-and-storage-port.md) · [ADR 0030 Boot-Locked 端侧 SQL 与类型化 Artifact](adr/0030-boot-locked-client-sql-and-typed-artifacts.md)。

---

## 1. 附件到 Agent 主链路（P0 Attachment-to-Agent）

- **真实输入模态透传**：`CatalogModel` → `WorkerModelConfig` → `apps/runtime-worker/provider.ts` 完整透传模型真实 `input` 模态（如 `["text", "image"]`），避免多模态模型被错误降级为纯文本而剥离 `ImageContent`。
- **纯附件消息与历史保真**：任务领取与历史窗口完整保留附件引用，不再过滤无文本的纯附件消息。
- **按需受控读取与衍生缓存（`FileDerivative`）**：
  - 图片在模型支持且策略允许时直接按需送入；
  - PDF、Office、CSV 与长音频通过受控提取/转写工具生成带版本溯源的 `FileDerivative`（按 `(version_id, processor_id, processor_version, options_hash)` 幂等缓存，继承原件 ACL）；
  - 不支持的二进制格式明确返回 `UNSUPPORTED_FORMAT`，杜绝模型臆造已读内容。

---

## 2. 统一 `StoragePort`（Local FS / S3 / Multipart / Presign）与流式传输

实现位于 [crates/control-plane/src/files.rs](../crates/control-plane/src/files.rs)、[storage_port.rs](../crates/control-plane/src/files/storage_port.rs) 与 [s3/mod.rs](../crates/control-plane/src/s3/mod.rs)：

- **统一数据模型**：逻辑上分为 `FileObject`、`FileVersion`（不可变版本）、`FileBlob`（不透明存储键，永不拼接用户文件名）、`FileLink`（聊天/业务记录锁定版本或知识库跟随 `published_version_id`）与 `FileDerivative`，经 `/api/files/{id}/{versions,links,derivatives}` 统一编目。
- **零内存放大流式上传**：使用 `OneChunkPerPoll` 消除 `multer` 贪婪缓冲，边以 64 KiB 分块落盘 `0o600` 临时文件（`.staging/*.part`）边计算增量 SHA-256 与魔数 MIME 嗅探（拒绝假冒文本 NUL 字节与伪装视频 MP4），落盘 `sync_all` 后原子重命名。
- **有界流式下载与 Range（200 / 206 / 416）**：通过 `tokio::fs::File` + `seek` + `take` + 64 KiB `ReaderStream` 与 `VerifyingStream` 边流式输出边校验字节长度与全量 SHA-256，限流采用滑动字节窗口（不误杀合规大文件首包）。
- **Local FS 与 S3 共用同一接口**：默认 `FILE_STORAGE=local`（零新增守护进程）；切换 `FILE_STORAGE=s3` 后由纯 Rust `reqwest` + SigV4 实现流式 PUT/GET、S3 Multipart 分段上传与查询预签名（兼容 Cloudflare R2、AWS S3 与可选单节点 RustFS）。
- **大文件断点续传（Resumable Chunked Uploads）**：面向 100 MiB–1 GiB 级业务文档与音视频，支持分片上传会话（校验分片偏移、累计 SHA-256 与幂等合并提交），断网重连仅补传未完成分片，并在过期后由后台维护任务自动回收未提交暂存块。

---

## 3. 纯 Rust SQLite FTS5-CJK 企业知识库 / Enterprise Knowledge Base

实现位于 [crates/control-plane/src/knowledge/](../crates/control-plane/src/knowledge/) 与 [KnowledgeCenter.tsx](../apps/web/KnowledgeCenter.tsx)：

- **CJK-Bigram + `xid_*` 精确编码索引**：复用内置 SQLite 3.55 FTS5（`content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'`）。纯 Rust 对连续中文生成滑动 2-gram（单字保 unigram），对 `VIP-2027`、`M-102`、`ops/vip-2027.md` 等编码/路径额外注入 `xid_*` 精确 token，解决内置 trigram 无法命中 2 字中文词的缺陷。
- **强制前置 ACL 过滤（Pre-LIMIT JOIN）**：两阶段查询（严格 AND 优先 → 命中不足 `limit` 时 OR 回退）在 `LIMIT` **之前**执行 `JOIN kb_chunks` + `JOIN knowledge_documents`，硬性过滤 `status = 'published' AND version_id = published_version_id AND visibility_scope IN authorized_scopes(actor)`：
  - `owner_admin`：`member_published` / `staff_published` / `owner_private`（可显式 `includeDrafts`）
  - `staff`：`member_published` / `staff_published`
  - `member`：仅 `member_published`（请求 `includeDrafts=true` 直接返回 `403`）
- **原子发版、即时撤回与防提示注入围栏**：
  - `POST /api/knowledge/documents/{docId}/publish` 单事务完成 `v1 -> v2` 切换；`withdraw` 即时从 FTS5 物理删除该文档 `rowid`。
  - 所有返回片段附带可点击精确引文（`docId + fileId + versionId + headingPath + lineStart..lineEnd`），正文强制封装在转义后的 `<kb_data trust="untrusted_document_data" ...>...</kb_data>` 围栏中，彻底阻断文档内 `</kb_data>` / `<script>` 提示注入逃逸。
- **黄金 105 查询基准门槛**：通过 [benchmarks/files/bench-kb-golden-100.mjs](../benchmarks/files/bench-kb-golden-100.mjs) 验收 **Recall@5 >= 95%**、**p95 <= 50 ms**、**0 ACL 泄露**、**0 未转义注入标签**。

---

## 4. Boot-Locked DuckDB-Wasm 本地分析与报告导出

实现位于 [crates/control-plane/src/analytics/](../crates/control-plane/src/analytics/)、[packages/analytics-client/](../packages/analytics-client/)、[packages/artifacts-adapter/exporters.ts](../packages/artifacts-adapter/exporters.ts) 与 [AnalyticsStudio.tsx](../apps/web/AnalyticsStudio.tsx)：

1. **授权快照导出（5k-Keyset + Pure-Rust `arrow-ipc` + Gzip）**：
   - `POST /api/analytics/datasets/prepare` 拦截全部系统/凭据表（`auth_*`、`approval_*`、`salami_*` 等返回 403），按角色自动对员工执行手机号/邮箱 PII 脱敏（`staff_masked`），每 5,000 行释放一次 SQLite 读连接以避免饿死 WAL checkpoint，最终原子生成 `.arrow.gz` 并返回 `DatasetManifest`。
   - `GET /api/analytics/datasets/{datasetId}/stream` 在流式输出前再次核验实时 `actor_id`、`expires_at` 与 `grant_epoch`（权限变更立即 403）。
2. **零 COOP/COEP 永久锁定 Worker**：
   - 懒加载自托管 `duckdb-eh.wasm` + `json.duckdb_extension.wasm`（锁定 `apache-arrow@^17.0.0`），启动即执行 `SET enable_external_access = false`、`SET autoinstall_known_extensions = false`、`SET autoload_known_extensions = false`、`SET lock_configuration = true`，再通过 `conn.insertArrowFromIPCStream()` 注入授权数据。
3. **零解析差分 AST 安全门与强终止取消**：
   - 每次执行 SQL 前调用 DuckDB 原生 `json_serialize_sql` 校验 AST：仅允许单条 `SELECT`/`SET_OPERATION`，严禁任何 `TABLE_FUNCTION`（阻断 `read_*` / URL 扫描）、写语句与非白名单表；超时（30s）或取消时直接 `worker.terminate()` 释放 Wasm 内存。
4. **多格式导出（`export-kit` + CJK PDF + XLSX + CSV/HTML）**：
   - 通过 `@openartifactsai/export-kit@0.43.4` + `@openartifactsai/wasm-export@0.43.4` 生成带不可见 `/ToUnicode` 文本层的可搜索中文 PDF-1.7；支持防公式注入 CSV、零脚本静态 HTML 与按需 XLSX 导出。

---

## 5. 客户端零 Python 文档解析栈 / Zero-Python Client Document Parsing

所有常用文档提取在客户端 Worker 或纯 Rust 侧完成，**4C4G 服务端零常驻 Python 进程**：

- **中文 PDF 解析**：Web / Electron 懒加载 Worker 运行 `pdfjs-dist` 并配静态 `cmaps/*.bcmap`（完整支持 CJK 字体映射与逐页文本抽取）。
- **Office 文档（DOCX / XLSX / PPTX）**：客户端采用 `fflate` + `fast-xml-parser` + `read-excel-file`（严禁使用存在 CVE 的 `xlsx@0.18.5`）；服务端按需采用纯 Rust `zip` + `quick-xml` + `calamine`。
- **流式校验与音频转写**：增量 SHA-256 校验（`hash-wasm` / Node `crypto`）+ Apache-2.0 TinyASR `type: "file"` 端侧长音频转写。

---

## 6. 跨端能力与降级矩阵 / Cross-Platform Capability & Degradation Matrix

| 能力 / Capability | Web | Desktop (Electron) | Android (Native + WebView) | iOS (Native + WKWebView) |
| --- | --- | --- | --- | --- |
| **附件流式下载保存** | `fetch` + Blob 下载 | `fetch` + 本地文件保存 | 原生 SAF 64 KiB 流式直写（无 Base64 过桥） | 原生 `URLSessionDownloadTask` → `UIDocumentPicker` |
| **本地应用文件存储 (`app_files`)** | IndexedDB / OPFS | SQLite `app-store.cjs` + `0o700` 不透明 `.blob` | 原生 `AppDataStore.kt` | 原生 `AppDataStore.swift` |
| **本地工作区租约 (`FileWorkspace`)** | 浏览器文件选择器 | `device-files.cjs` 多目录 TTL 租约 + DLP + 流式读取 | 沙箱授权文档 | 沙箱授权文档 |
| **本地 DuckDB-Wasm SQL 分析** | Boot-Locked `duckdb-eh.wasm` Worker | Boot-Locked `duckdb-eh.wasm` Worker + `analytics.delegate_sql` 接收端 | 轻量原生 KPI/报告查看 + `ACTION_SEND` 分享 + **显式委派重 SQL 至在线 Desktop**（`<= 200` 行 / 30s） | 轻量原生 KPI/报告查看 + `UIActivityViewController` 分享 + **显式委派重 SQL 至在线 Desktop**（`<= 200` 行 / 30s） |
| **中文 PDF / Office 解析** | 懒加载 Worker (`pdfjs-dist`+CMaps / `fflate`) | 懒加载 Worker + 本地流式读取 | 查看衍生摘要/原件预览 | 查看衍生摘要/原件预览 |
| **CSCAP 审批确认** | 独立审批 Portal / Passkey | `main.cjs` 隔离模态 `BrowserWindow` + `safeStorage` P-256 | 原生 Compose `ModalBottomSheet` + StrongBox/TEE P-256 + `BiometricPrompt` | 原生 SwiftUI Sheet + Secure Enclave P-256 + `LAContext` |
