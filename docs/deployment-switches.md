# 部署开关、4C4G 资源预算与运维演练手册 / Deployment Switches, 4C4G Budget & Runbook

本文档汇总独立纯 Rust（Axum）控制面 `value-brand-control` 的全部环境变量开关、4C4G 单机资源预算与压测检查清单、在线 WAL 备份/恢复手册、可选 S3 / RustFS 迁移步骤以及 Zero-Hono 审计验证方法。完整安装教程见 [self-hosting.md](self-hosting.md)。

---

## 1. 环境变量开关总览 / Complete Environment Switches

### 1.1 核心实例与安全开关 / Core Instance & Security

| 变量名 / Variable | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `VALUE_BRAND_PRODUCT` | `vivian` | 产品配置：`vivian`（社群与业务完整版）或 `blank`（空白基座） |
| `MODULES` | 随产品 JSON | 设为 `empty` 可关闭默认社群模块；`community` 开启社群与业务模块 |
| `DATA_DIR` | `.data`（生产 `/var/lib/fioly` 或 `/data`） | SQLite (`app.sqlite`)、本地附件 (`files/`)、数据集 (`datasets/`)、助手运行目录 (`agent/`) 根目录 |
| `HOST` / `PORT` | `127.0.0.1` / `4310` | 控制面监听地址与端口（生产环境建议仅绑定回环，由 Caddy/Nginx 终结 TLS） |
| `NODE_ENV` | `production` | 设为 `development` 或传入 `--dev` 时开放本地回环 CORS 与开发种子账号 |
| `BETTER_AUTH_URL` | `http://127.0.0.1:4310` | 对外完整站点源（生产为 `https://your.domain`，决定 Cookie `Secure` 与默认 Origin） |
| `BETTER_AUTH_SECRET` | **必填** | 会话签名密钥（建议 `openssl rand -hex 32`） |
| `TRUSTED_ORIGINS` | 空 | 逗号分隔的额外受信任 Origin（如公网 IP 直连入口 `https://203.0.113.8:8443`） |
| `WEB_DIST_DIR` | `apps/web/dist` | 静态前端构建产物目录（支持 `.br`/`.gz` 预压缩协商与 `/fioly-sandbox.html` S2 CSP） |
| `AUTH_BOOTSTRAP_FILE` | 空 | 配合 `--bootstrap` 一次性初始化管理员账号的 `0600` 凭据文件路径（用后即删） |

### 1.2 模型网关与按需 Pi Worker / Model Gateway & PiSupervisor

| 变量名 / Variable | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `MODEL_GATEWAY` | `direct` | `direct`（直连渠道）、`new-api`（对接可选 New API 网关）或 `mock`（离线测试/本地确定性业务助手） |
| `MODEL_PROVIDER` / `MODEL_ID` / `MODEL_API_KEY` / `MODEL_BASE_URL` | 空 | `MODEL_GATEWAY=direct` 时的默认直连上游配置（亦可在管理面板多渠道密文托管） |
| `NEW_API_URL` / `NEW_API_CONSOLE_URL` | 空 | `MODEL_GATEWAY=new-api` 时的内网调用地址与对外控制台 HTTPS 地址 |
| `NEW_API_ADMIN_TOKEN` / `NEW_API_CHANNEL_TOKEN` / `NEW_API_PRICING_TOKEN` | 空 | New API 最小权限分权令牌；`NEW_API_AUTO_SYNC=0` 可关闭每分钟自动同步 |
| `PI_WORKER_PATH` | `dist/pi-worker.min.mjs` | 按需拉起的 Node 24 Pi Worker 打包入口；空闲后自动回收到 0 进程 |

### 1.3 文件存储、S3/RustFS 与端侧语音 / File Storage & Optional Speech

| 变量名 / Variable | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `FILE_STORAGE` | `local` | `local`（默认本地流式文件系统，0 额外进程）或 `s3`（兼容 R2 / AWS S3 / RustFS） |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_REGION` | 空 | `FILE_STORAGE=s3` 时必填的对象存储端点、桶名与区域 |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | 空 | S3 SigV4 访问凭据（仅保存在 `0600` 环境文件中） |
| `VALUE_BRAND_NEUTTS` | `0`（关闭） | 默认关闭服务端 `/api/speech`（全端优先纯端侧语音，见 [speech-on-device.md](speech-on-device.md)）；仅显式设为 `1` 时挂载可选服务端语音路由 |
| `VALUE_BRAND_VOICE_DIR` | `<DATA_DIR>/voices` | 启用服务端可选 NeuTTS 时的参考音频与 `transcript.txt` 目录 |
| `VALUE_BRAND_NEUTTS_MODEL_DIR` / `VALUE_BRAND_NEUTTS_BINARY` | 自动发现 | Desktop 客户端本地 `neutts-plain750` 模型目录与可选本地推理二进制路径 |

### 1.4 推送与旧版实时通道 / Push & Legacy Realtime

| 变量名 / Variable | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `REALTIME_URL` | 空（内置 SSE） | 默认使用控制面内置 `/api/realtime/events` SSE；仅兼容旧客户端时配置 Centrifugo |
| `CENTRIFUGO_TOKEN_SECRET` / `CENTRIFUGO_API_KEY` | 空 | 旧版 Centrifugo 兼容模式凭据 |
| `FIOLY_ANDROID_GOOGLE_SERVICES` / APNs 凭据 | 空 | 可选移动端后台推送通道配置 |

---

## 2. 4C4G 单机资源预算与压测检查清单 / 4C4G Resource Budget & Soak Checklist

面向标准 **4 vCPU / 4 GiB RAM** 单机部署（零额外常驻数据库、零 Python/OCR/RAG 守护进程）：

| 组件 / Component | 空闲 RSS 预算 | 峰值 RSS 预算 | 约束与防退化手段 |
| --- | --- | --- | --- |
| `value-brand-control`（Rust Axum + SQLite WAL + FTS5） | ~25–60 MiB | <= 350 MiB | 64 KiB 流式上传/下载（100 MiB 上传仅 +0.4 MiB 私有内存）；5k-keyset Arrow 导出分段释放读连接 |
| 按需 `pi-worker.min.mjs`（Node 24） | **0 MiB**（空闲自动回收） | <= 384 MiB / 并发回合 | 仅真实 LLM 回合按需拉起；受限超时与输出上限 |
| SQLite WAL + 页缓存 + 临时数据集 (`datasets/`) | 视库体量 | <= 512 MiB | 主动 TTL 清理与 `PRAGMA wal_checkpoint`；0 残留 `.part`/`.tmp` |
| 反向代理（Caddy） + 系统预留 | ~40 MiB | <= 150 MiB | 开启 SSE 透传、关闭响应缓冲 |
| **合计安全水位（含 OS 页缓存余量）** | **< 150 MiB** | **< 1.5 GiB（留 >60% 余量）** | 远低于 4 GiB 上限，支持长期稳定运行 |

### 压测与发布前检查清单 / Soak & Release Gate Checklist

```bash
# 1. CI 快速冒烟并发压测 + 在线 WAL 备份一致性核对（默认 30 秒）
node scripts/verify-soak-and-backup.mjs --duration-sec 30 --concurrency 4

# 2. 完整 2 小时 4C4G 浸泡压测（7200 秒，针对目标实例或独立进程）
node scripts/verify-soak-and-backup.mjs \
  --duration-sec 7200 \
  --concurrency 6 \
  --max-rss-delta-mb 256

# 3. 知识库 105 黄金查询基准（Recall@5 >= 95%, p95 <= 50ms, 0 ACL 泄露, 0 注入逃逸）
node benchmarks/files/bench-kb-golden-100.mjs

# 4. Vivian Club 50 任务业务与安全评测（R0/R1 >= 90%, R2 100% 提案 0 自动执行, 8/8 攻防阻断）
node benchmarks/business/eval-50-tasks.mjs
```

上线前核对项：
- [ ] `soak.totalErrors === 0`，RSS 增量稳定无单调泄漏
- [ ] `orphanedTempFiles.length === 0`（`<DATA_DIR>/files/.staging` 与 `datasets/` 零孤儿 `.part`/`.tmp`）
- [ ] 在线备份 `PRAGMA integrity_check === ok`，全部核心与业务表行数 0 漂移，本地附件 SHA-256 0 失配
- [ ] `GET /api/ready` 返回 `200 {"ok":true}`，`value-brand-control --healthcheck` 退出码 `0`

---

## 3. 在线备份与灾难恢复手册 / Backup & Restore Runbook

### 3.1 零停机在线备份（Online WAL Backup）

严禁直接 `cp app.sqlite` 拷贝运行中的 WAL 数据库！必须使用控制面内置 SQLite Online Backup API：

```bash
# 裸机 systemd 一键完整备份（自动打包 app.sqlite、files/、agent/、fioly.env 与 SHA256SUMS）
sudo fioly backup

# 或直接调用控制面二进制生成一致性数据库备份：
value-brand-control --backup /var/lib/fioly/app.sqlite /var/lib/fioly/backups/app-$(date +%Y%m%d-%H%M%S).sqlite
```

备份目录必须同时保留 `app.sqlite`、`files/`（Local FS 模式）、`model-channels.key`（若配置多渠道直连密钥）与 `fioly.env`（加密异地留存）。

### 3.2 一致性验证与恢复（Verify & Restore）

```bash
# 1. 校验备份清单与完整性
cd /var/lib/fioly/backups/<backup-dir>
sha256sum -c SHA256SUMS

# 2. 裸机 systemd 一键回滚恢复（先校验 SHA256SUMS，停服清理残留 -wal/-shm，还原后验证健康）
sudo fioly rollback /var/lib/fioly/backups/<backup-dir>

# 3. 手动恢复步骤（维护窗口）
sudo systemctl stop fioly
rm -f /var/lib/fioly/app.sqlite-wal /var/lib/fioly/app.sqlite-shm
cp /path/to/verified-app.sqlite /var/lib/fioly/app.sqlite
chown fioly:fioly /var/lib/fioly/app.sqlite
sudo systemctl start fioly
value-brand-control --healthcheck
```

---

## 4. 可选 S3 / RustFS 对象存储迁移 / Optional S3 / RustFS Migration

默认 `FILE_STORAGE=local` 足以支撑绝大多数单机部署。当需要独立对象存储（如 Cloudflare R2、AWS S3 或自托管单节点 RustFS 1.1.0）时：

1. 在目标对象存储创建私有桶（开启版本控制与加密），准备最小权限访问密钥（仅限该桶 `GetObject` / `PutObject` / `DeleteObject` / `AbortMultipartUpload`）。
2. 在停写窗口执行一次完整备份（`sudo fioly backup`），使用 `rclone` 或对象存储 CLI 将 `<DATA_DIR>/files/` 下的既有对象按原键同步至目标桶（跳过 `.staging/`），并逐个核对对象字节数与 SHA-256。
3. 编辑 `/etc/fioly/fioly.env`（`chmod 600`）：
   ```dotenv
   FILE_STORAGE=s3
   S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   S3_BUCKET=fioly-prod-files
   S3_REGION=auto
   S3_ACCESS_KEY_ID=<access-key>
   S3_SECRET_ACCESS_KEY=<secret-key>
   ```
4. 重启服务 `sudo fioly restart`，验证新附件上传（`POST /api/files`）、Range 下载（`206`）与旧附件读取均通过后再归档本地旧文件副本。
5. 若评估自托管 RustFS，需为 4C4G 宿主机额外预留 ~250–400 MiB 常驻内存并限制并发扫描。

---

## 5. Zero-Hono 与契约回归验证 / Zero-Hono & Contract Verification

仓库已彻底移除 Hono 服务端运行时，所有 HTTP 路由由独立 Rust Axum 控制面承载。每次发布或修改服务端路由前执行：

```bash
# 确认仓库零 Hono 源码与直接依赖残留
pnpm run audit:no-hono

# 运行控制面冒烟套件（Axum 独立模式）
pnpm run smoke

# 运行全部 14 套 .jsonl 契约回归套件（375 步）
pnpm run check:api
```
