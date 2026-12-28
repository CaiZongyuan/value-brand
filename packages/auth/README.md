# 账号初始化与实时通知

开发实例显式设置 `NODE_ENV=development`，在独立数据库中按邮箱补齐[三个开发账号](../../docs/connection-and-auth.md)。重启沿用现有账号、角色和会话。未设置 `NODE_ENV` 时使用空账号库，设置 `AUTH_BOOTSTRAP_FILE` 可导入账号。

## 生产首启

1. 使用独立的数据目录，设置 `NODE_ENV=production` 和站点的 HTTPS 地址 `BETTER_AUTH_URL`。每个实例为 `BETTER_AUTH_SECRET`、`CENTRIFUGO_TOKEN_SECRET`、`CENTRIFUGO_API_KEY` 分别生成 32 个随机字节，编码为十六进制保存。重启沿用同一组密钥。
2. 在仅部署方和服务进程可读的临时文件中写入 UTF-8 JSON 数组，设置 `AUTH_BOOTSTRAP_FILE` 为其绝对路径。每条记录有 `email`、`name`、`role` 和 `password`，邮箱唯一，角色取 `user` 或 `admin`，密码 12 至 128 位。首次至少提供一个管理员。启动时 Better Auth 处理密码并创建缺少的账号。
3. 验证登录后移除该环境变量和临时文件。后续通过同一流程增加账号。已有邮箱的密码和角色以当前数据库记录为准。启用过开发账号的数据库会被生产进程拒绝。

## Centrifugo 6

加载 [config.json](../../infra/centrifugo/config.json)。在 Centrifugo 进程中把 `CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY` 设为应用的 `CENTRIFUGO_TOKEN_SECRET`，`CENTRIFUGO_HTTP_API_KEY` 设为应用的 `CENTRIFUGO_API_KEY`。生产用 `CENTRIFUGO_CLIENT_ALLOWED_ORIGINS` 覆盖开发来源，包含实际 Web 站点和已启用宿主的来源。公网只代理 `/connection/websocket`。应用的 `CENTRIFUGO_API_URL` 指向服务端可达的内部基地址，默认 `http://127.0.0.1:8000`。

客户端用 `GET /api/realtime/token` 获取及续签 60 秒连接令牌。服务端自动订阅 `personal:#<userId>`，`publication.data` 只有 `{seq}`。订阅完成、重连或收到提示时，用本账号已保存的游标调用 `GET /api/sync?after=<cursor>`，首次从零开始。整页保存后才推进游标，`more=true` 时继续补拉。游标超前返回 `409`，刷新可见快照后从零补拉。未配置签名密钥时令牌接口返回 `503`，仍可用同步接口。

在有 Docker 的机器上设置 `CENTRIFUGO_TEST_DOCKER=1`，执行 `pnpm exec vitest run packages/auth infra/centrifugo` 可使用临时容器验证多设备隔离和暂停恢复。
