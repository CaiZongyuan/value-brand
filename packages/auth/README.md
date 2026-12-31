# 账号初始化与实时通知

开发实例显式设置 `NODE_ENV=development`，在独立数据库中按邮箱补齐[三个开发账号](../../docs/connection-and-auth.md)。重启沿用现有账号、角色和会话。未设置 `NODE_ENV` 时使用空账号库，设置 `AUTH_BOOTSTRAP_FILE` 可导入账号。

## 生产首启

1. 使用独立的数据目录，设置 `NODE_ENV=production` 和站点的 HTTPS 地址 `BETTER_AUTH_URL`。每个实例为 `BETTER_AUTH_SECRET` 生成 32 个随机字节，编码为十六进制保存。使用现有 Compose 或单独启用旧版连接时，为 `CENTRIFUGO_TOKEN_SECRET` 和 `CENTRIFUGO_API_KEY` 分别生成独立密钥。重启沿用同一组密钥。
2. 在仅部署方和服务进程可读的临时文件中写入 UTF-8 JSON 数组，设置 `AUTH_BOOTSTRAP_FILE` 为其绝对路径。每条记录有 `email`、`name`、`role` 和 `password`，邮箱唯一，角色取 `user` 或 `admin`，密码 12 至 128 位。首次至少提供一个管理员。启动时 Better Auth 处理密码并创建缺少的账号。
3. 验证登录后移除该环境变量和临时文件。增加管理员可再次导入，普通会员由管理员邀请。已有邮箱的密码和角色以当前数据库记录为准。启用过开发账号的数据库会被生产进程拒绝。

## 邀请会员入驻

1. 管理员从「我的 → 管理面板 → 邀请会员」打开邀请列表，点击「创建邀请」。每份邀请有效 24 小时，可创建一个普通账号。空白配置和社群配置共用这个入口。
2. 创建后立即复制链接，或将服务地址与邀请码一起交给受邀人。链接使用管理员当前连接的站点地址，请确保受邀设备可以访问。列表保留编号、时间和领取状态，关闭窗口后可按编号撤销尚未领取的邀请，或刷新查看状态。
3. 受邀人打开链接，或在登录页选择「使用入驻邀请」并粘贴链接或输入邀请码。核对实例名和服务地址，再填写姓名、邮箱和密码。生产密码为 12 至 128 位，开发实例为 6 至 128 位。账号创建后通过原有登录接口进入个人助手。如果连接在提交后中断，可在原表单重试，也可直接回到登录页使用刚设置的邮箱和密码。

管理员通过 `GET /api/admin/member-invitations` 查看记录，通过同路径 `POST` 携带 UUID `requestId` 创建，撤销使用 `POST /api/admin/member-invitations/:id/revoke`。相同管理员使用同一请求 ID 重试会取得同一份有效邀请。邀请码在链接的 URL 片段中，客户端读取后清除片段。请求体、响应体和完整邀请链接均应排除在日志之外。

客户端向 `POST /api/member-invitations/verify` 提交 `instanceId` 和 `code` 核验邀请，再向 `POST /api/member-invitations/claim` 加上 `requestId`、`name`、`email` 和 `password`。服务端启动时在业务库新增 `auth_member_invites`，保存邀请码摘要和领取记录。服务端使用 Better Auth 的密码策略与散列函数，提交前重新检查状态，在同一 SQLite 事务内写入普通用户、凭据和领取结果。同一领取请求重试只返回成功回执，登录仍通过 `POST /api/login` 验证密码并建立会话。

运行 `pnpm exec vitest run packages/auth apps/web/Login.test.tsx apps/web/MemberInvitations.test.tsx` 验证开发账号、生产首启与重启、并发领取、过期撤销、跨实例隔离和客户端操作。

## 内置 SSE

`/api/server-info` 声明 `capabilities.realtimeSse` 后，客户端用同源 Cookie 或 Bearer 请求 `GET /api/realtime/events`，同时携带 `X-Expected-User`。首帧与变更帧只含 `{seq}`。连接就绪、重连和回到前台时从本地游标调用 `/api/sync`。流不可用时前台继续定期补拉。退出一个会话只关闭相关连接。[服务端](events.ts) · [客户端](../client-runtime/events.ts) · [实测记录](../../docs/connection-and-auth.md#实时通信联调)

## Centrifugo 6 兼容通道

加载 [config.json](../../infra/centrifugo/config.json)。在 Centrifugo 进程中把 `CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY` 设为应用的 `CENTRIFUGO_TOKEN_SECRET`，`CENTRIFUGO_HTTP_API_KEY` 设为应用的 `CENTRIFUGO_API_KEY`。生产用 `CENTRIFUGO_CLIENT_ALLOWED_ORIGINS` 覆盖开发来源，包含实际 Web 站点和已启用宿主的来源。公网只代理 `/connection/websocket`。应用的 `CENTRIFUGO_API_URL` 指向服务端可达的内部基地址，默认 `http://127.0.0.1:8000`。

客户端用 `GET /api/realtime/token` 获取及续签 60 秒连接令牌。服务端自动订阅 `personal:#<userId>`，`publication.data` 只有 `{seq}`。订阅完成、重连或收到提示时，用本账号已保存的游标调用 `GET /api/sync?after=<cursor>`，首次从零开始。整页保存后才推进游标，`more=true` 时继续补拉。游标超前返回 `409`，刷新可见快照后从零补拉。未配置签名密钥时令牌接口返回 `503`，仍可用同步接口。

按类型和对象刷新视图的客户端可请求 `GET /api/sync?after=<cursor>&compact=1`。每次最多扫描当前账号接下来的 2,000 条记录，按 `(kind, key)` 取最后一条，按序号升序返回至多 100 项。相同对象的撤权和内容更新会分别保留。客户端按返回的 `cursor` 和 `more` 补拉，处理完全部页后再持久化游标。需要逐条事件的调用者省略 `compact`。

在有 Docker 的机器上设置 `CENTRIFUGO_TEST_DOCKER=1`，执行 `pnpm exec vitest run packages/auth infra/centrifugo` 可使用临时容器验证多设备隔离和暂停恢复。
