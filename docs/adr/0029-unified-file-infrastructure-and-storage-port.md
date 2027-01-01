# 统一文件基础设施、内置 StoragePort 与 Rust SQLite FTS5 企业知识库

为解决 Issue #8 暴露的聊天附件到 Agent 断点、流式传输内存放大、多端文件契约分裂与轻量企业知识库检索问题，本决策在 4C4G 单机零新增常驻服务约束下，确立**统一 `FileRef` 契约 + 内置 `StoragePort`（默认 Local FS + 升级现有 `s3`）+ 纯 Rust SQLite 3.55 FTS5 CJK-Bigram 知识检索**方案。[控制面决策](0019-axum-control-plane.md) · [本机优先应用](0016-local-first-apps.md) · [统一数据空间](0026-unified-dataspace-and-runtime-lifecycle.md)

## 核心机制

- **打通附件到 Agent 主链路（P0）**：
  - `CatalogModel` → `WorkerModelConfig` → `apps/runtime-worker/provider.ts` 透传真实 `input` 模态（`["text"]` / `["text", "image"]`），解除硬编码 `input: ['text']` 导致 `@earendil-works/pi-ai` 剥离全部 `ImageContent` 的缺陷。
  - `claim_chat_run` 与历史窗口同时读取 `attachments` 并移除 `AND text<>''` 过滤，修复纯附件消息被静默丢弃及 `JournaledDeviceSession` 丢弃 `run.history` 的问题。
  - 鉴于 `@earendil-works/pi-ai@1.12.0` 原生仅支持 `TextContent | ImageContent`，图片在模型支持且策略允许时可原生按需传入；PDF、音频、CSV、Office 文档统一经受控提取/转写工具生成带溯源版本的 `FileDerivative`，经受限 Host Tool（`files.list/stat/read/extract`，强制 `requester ∩ room audience` 复核与字节/页数上限）按需供给，不支持格式明确返回 `UNSUPPORTED_FORMAT` 而非臆造已读。
- **统一逻辑模型与流式传输（兼容旧 `files_attachments`）**：
  - 逻辑分层为 `FileObject`、`FileVersion`（不可变）、`FileBlob`（不透明 storage key，绝不拼接用户文件名）、`FileLink`（聊天/记录 pin 历史版本，知识库显式绑定 `published_version_id`）、`FileDerivative`（按 `(version_id, processor@ver, options_hash)` 幂等缓存并继承原件 ACL）与 `UploadSession`（M3 可选 100 MiB–1 GiB 断点续传）。
  - **解决 `multer 3.1.0` 贪婪缓冲缺陷**：用 `OneChunkPerPoll` 包装请求流再调用 `field.chunk().await`，边流式增量 `Sha256` 与头部 `detect_mime` 嗅探边落盘临时文件（`0o600` + `sync_all` + 原子 rename），消除旧链路 3.3× 内存放大（100 MiB 上传实测峰值私有内存由 **+329.52 MiB 降至 +0.38 MiB**）。
  - **有界流式下载与 Range**：采用 `tokio::fs::File` + `seek` + `take` + `ReaderStream::with_capacity(64 KiB)` + `Body::from_stream`（实测 902–990 MiB/s、峰值私有内存 +2.28 MiB），将限流由整文件一次性扣减改为滑动字节速率窗口。
- **内置 ~150 LOC `StoragePort`，拒绝 OpenDAL 与默认 RustFS**：
  - 在控制面内统一 `StoragePort`（`stat / open_read_range / begin_stage / commit_stage / abort_stage / delete / capabilities`），Local FS 与 S3 共用同一套 HTTP 路由、鉴权、`files/formats.rs` 严格 MIME 校验与后台 GC/维护调度。
  - 删除 `s3/mod.rs` 中 ~960 行重复 HTTP/MIME 逻辑（同时修复其弱化 MIME 校验与上传后全量回读内存的缺陷），基于现有 `reqwest 0.12` + `s3/sigv4.rs` 以 ~250–300 行零新增 crate 实现流式 PUT/GET、S3 Multipart 与查询预签名。
  - Local FS + SQLite 保持唯一默认部署（0 新增守护进程）；R2 / S3 / RustFS 1.1.0 仅作为可选外部配置。
- **纯 Rust SQLite 3.55 FTS5 企业知识库（借鉴 QMD 思路，零外部运行时依赖）**：
  - 复用 `rusqlite 0.44` 内置的 SQLite 3.55.0 `ENABLE_FTS5` 与 `content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'`。
  - 移植 QMD 的结构化分段与 CJK 规范化思路：纯 Rust 对连续 CJK 生成滑动 2-gram（单字保 unigram）并对 `M-102`/`VIP-2027` 编号与文件名注入 `xid_*` 精确 token；查询采用两阶段（AND 优先 → 不足 K 时 OR 回退）且**强制在 `LIMIT` 之前完成 `status='published' AND version_id=published_version_id AND acl_visible(actor)` 连接过滤**，严禁全局 Top-K 后过滤。
  - 命中后由 `rowid` 回查 `kb_chunks` 原始段落返回可点击精确引文（`fileId + versionId + heading/page/line`），原文不重复落入 FTS5 索引（省 45% 磁盘，且撤回/删档即时失效）。
- **跨端 `FileWorkspace` 与本地文档解析栈**：
  - 补齐 Desktop（`app-store.cjs`）、Android（`AppDataStore.kt`）与 iOS（`AppDataStore.swift`）缺失的原生 `app_files` 表及二进制句柄契约（`import/open/publish/export`）；修复 Web `app.files.list()` `getAll` 内存缺陷与 Desktop `device-files.cjs` `list()` 逐文件全量读取瓶颈；彻底淘汰 Mobile 下载全量 Base64 过桥，改为原生 64 KiB 流式直写 SAF / `URLSessionDownloadTask`。
  - 端侧解析零常驻 Python 进程：Web/Electron 懒加载 Worker 运行 `pdfjs-dist`（**配静态 `cmaps/*.bcmap` 支持中文 PDF**）、`fflate` + `fast-xml-parser` + `read-excel-file`（Office 提取，禁用有 CVE 的 `xlsx@0.18.5`）、`hash-wasm`（流式增量 SHA-256）与 Apache-2.0 TinyASR `type: "file"` 离线音频转写；服务端按需使用纯 Rust `calamine` + `zip` + `quick-xml`。

## 考虑过的方案

- **引入 Apache OpenDAL（`0.60.0`）**：实测即使 `default-features = false` 仅开 `fs` + `s3`，仍向 `Cargo.lock` 注入 **+94 个新条目（+35%，含 35 处主版本冲突）**，并拉入 `reqwest 0.13` + `aws-lc-sys` + **CMake C 编译链**，Release 裁剪包体膨胀 **+2.24 MiB（+59%）**、编译 +79s、且其 `FsWriter` 省略 Unix `0o600` 权限设置；仅当未来需接入 ≥4 种非 S3 原生存储协议且升级至 `reqwest 0.13` 时再评估。
- **默认捆绑 RustFS 单节点**：4C4G 环境下单节点空闲即占 ~250 MiB RSS，且 2M 小对象 scanner 存在历史内存尖峰风险；保留作为可选 S3 兼容后端即可。
- **引入 QMD（`tobi/qmd`）作为知识库运行时依赖**：QMD Hybrid 需 2.0–2.2 GB GGUF 模型下载与 2.5–4+ GB 驻留内存，远超 4C4G 预算且不承担企业 ACL；内置 Rust SQLite FTS5 CJK-Bigram 实测在 10k 文档达 **100% Recall@5、0.958 MRR@5、0 泄露、0.163 ms p50 / 6.06 ms p95**（较内置 `trigram` 彻底规避 2 字中文 0% 召回与静默误召回缺陷）。
- **引入 Paperless-ngx / Open WebUI 源码或常驻 OCR/RAG 服务**：Paperless-ngx（GPL-3.0）与 Open WebUI（Custom BSD-3 品牌条款）存在许可证约束且违背轻量默认部署。

## 代价与取舍

自维护 S3 Multipart 与预签名需额外约 250–300 行纯 Rust 代码并维持真实 S3/R2 兼容集成测试；FTS5 `content=''` 模式需在 Rust 侧基于 `kb_chunks` 原始段落计算高亮片段。该取舍换来了零新增常驻服务、零 C/CMake 编译污染、极低 4C4G 内存占用以及确定性的中英文检索与零越权泄露保障。
