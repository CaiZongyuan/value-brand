# 附件、联网检索和只读 MCP

## 附件存储

`FILE_STORAGE=local` 为默认值。服务端将内容写入实例数据目录的 `files/`，上传暂存区为 `files/.staging/`。备份和恢复时让业务库、执行库和文件内容使用同一恢复点。

`FILE_STORAGE=s3` 使用私有桶。预先建桶并授予实例对 `attachments/` 前缀的 GetObject、PutObject 和 DeleteObject 权限。通过服务端环境提供 `S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`S3_BUCKET` 和下表中的两项。连接使用路径式寻址，客户端每次经实例鉴权。暂存区仍需可写。

| 后端 | S3_ENDPOINT | S3_REGION |
| --- | --- | --- |
| RustFS | `http://rustfs:9000` 或部署的 HTTPS 地址 | 如 `us-east-1` |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | `auto` |

服务启动后每批复制 16 个旧 SQLite BLOB，逐件核验长度与 SHA-256，成功后更新 `files_attachments.storage`。保留原 BLOB、文件 ID 与授权供恢复。失败的文件仍从 SQLite 读取，五分钟后重试。切换到 S3 后，本地存量文件继续从原卷读取。S3 对象绑定端点和桶，恢复时须提供原端点和桶。可用以下查询核对进度。

```sql
SELECT storage, state, count(*) FROM files_attachments GROUP BY storage, state;
```

## 上传、读取与回收

- `POST /api/files` 接收单个 multipart 字段 `file`，返回 `{id, name, mime, size}`。每件上限 8 MiB，每条消息最多 6 件，账号总配额 256 MiB。
- `GET /api/files/:id` 支持单段字节范围，成功返回 206，范围无效返回 416。同路径 HEAD 复核权限和对象状态。草稿恢复时由所有者请求 HEAD 续期。连续 30 天未访问的未发送附件可回收，过期后需重新选择。消息事务内确认的引用和生成的成果长期保留。
- 上传每账号并发 3，实例并发 12，每账号每分钟 32 次、64 MiB 表单流量。下载与 HEAD 合计每账号并发 6，实例并发 24，每账号每分钟 240 次、256 MiB 内容流量。限流返回 429 与 `Retry-After` 秒数，配额或大小超限返回 413，磁盘不足返回 507。
- 隔离实测使用 `RUSTFS_BIN` 指向本地 RustFS 1.1.0 可执行文件，执行 `pnpm exec vitest run packages/files/test/rustfs.test.ts`。测试在回环地址启动临时进程，生成临时凭据和私有桶，结束后清理。

## 设备上的搜索与 MCP

在「应用 → 本机插件」配置公开 HTTPS 端点和允许使用的只读 MCP 工具名，按需填入该端点的访问令牌。地址及允许名单按实例和账号隔离，令牌只放在执行设备内存中。升级后在设备上重新连接。每次请求先显示目标和输入，确认后由设备连接外部服务。搜索先用 Bing，失败或缺少有效结果时再尝试 DuckDuckGo。每个来源限时 5 秒，最多返回 5 项结果。

普通网页和 MCP 使用 HTTPS 标准端口，响应上限 1 MiB，交给助手的预览上限 12 KiB。Web 和手机使用无凭据 Fetch，目标站需支持跨域访问。桌面宿主校验公网 DNS 并固定目标地址，使用独立请求。MCP 工具需要 `readOnlyHint=true`，调用前重新发现并复核允许名单。每次查询最多 16 个标量参数、合计 4 KiB。[客户端工具](../device-client/external.ts) · [桌面连接](../../apps/desktop/device-fetch.cjs)

## 状态与复验

实例的 `GET /api/tools/status` 要求登录，返回 `execution: "device"`。设备的实际可用性和连接状态显示在本机。旧版网页和 MCP 代办接口返回 410。单独调试 Node 适配器时可使用隔离的 CLI 验证程序及其进程环境变量。

在仓库根目录执行以下命令。Hono 使用隔离的内存测试应用，`x-user` 是测试身份。Vitest 使用模拟网络。最后一条命令会实际访问配置的搜索来源和公开的 Microsoft Learn 网页及 MCP，进程内覆盖 MCP 配置并清除继承的 MCP 令牌。它按工具报告首次和同进程第二次执行耗时，各次独立建连。将 `WEB_SEARCH_PROVIDERS` 设为 `duckduckgo,bing` 可在首选来源限流时观察回退。

```powershell
pnpm exec hono --help
pnpm exec hono request /api/tools/status packages/files/test/app.ts -H 'x-user: alice'
pnpm exec vitest run packages/files packages/agent
node packages/files/test/live.ts
```
