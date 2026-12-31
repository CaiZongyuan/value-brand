# New API 网关

[ADR 0012](../../docs/adr/0012-model-access.md) · [接口](../contracts/gateway.ts) · [官方发行版 v1.0.0-rc.53](https://github.com/QuantumNous/new-api/releases/tag/v1.0.0-rc.53)

## 接入

渠道管理与模型发现见[管理面板接入](../../docs/self-hosting.md#在-fioly-中配置-new-api)。使用固定版本的隔离 Docker 环境运行 `node --import tsx packages/new-api/tests/channel-probe.mjs` 可验证两套令牌的权限、不同协议的模拟 HTTPS 上游、渠道改名和密钥轮换、启停、丢失响应恢复及缓存期间的模型刷新。

1. 按项目步骤初始化实例和 `.env`。给 `NEW_API_SESSION_SECRET` 和 `NEW_API_ENCRYPTION_KEY` 分别生成独立的随机值，每个使用 32 个随机字节的 64 位十六进制编码。妥善保存两者及数据库备份。
2. 运行 `docker compose --profile model-gateway up -d new-api`。默认仅应用和网关共享专用网络。首次初始化可临时用本机 Compose 覆盖文件给 `new-api` 增加 `ports: ["127.0.0.1:13000:3000"]`，在受控环境完成 `/setup`、授权上游渠道、定价和管理访问令牌配置，随后撤下端口映射并重建网关容器。保持新用户赠送额度为 0、密码登录开启、`PASSWORD_LOGIN_ENCRYPTION_ENABLED=false`。本适配器使用服务内网或 HTTPS，普通影子账号使用独立的随机口令登录。
3. 将管理账号的限权访问令牌填入应用的 `NEW_API_ADMIN_TOKEN`，范围为 `user:read`、`user:write`，定期轮换。应用设置 `MODEL_GATEWAY=new-api`，`MODEL_PROVIDER` 和 `MODEL_ID` 对应服务器配置的渠道协议和模型。`NEW_API_URL` 默认 `http://new-api:3000`，外置实例填写 HTTPS 地址，可带反向代理的公共路径前缀和末尾 `/v1`。管理路径在此前缀下使用 `/api`，推理使用 `/v1`。本机调试支持 HTTP 回环地址。重建应用容器以读取新配置。管理操作通过应用现有的管理员授权入口调用 `configure`。
4. 服务端只在网关模式使用 `openNewApi(db)`。`credentials` 返回本主体调用密钥和以 `/v1` 结尾的 OpenAI 兼容地址。Anthropic SDK 使用去掉末尾 `/v1` 的源地址拼接 `/v1/messages`。网关配置不足、身份核验失败、未开通或操作待核对时拒绝新调用，读取不到的余额为 `null`。`direct` 和 `mock` 模式可以单独运行。

## 协议与恢复

- 每个应用数据库对应一个实例。`new_api_accounts` 按 `[kind,id]` 绑定随机用户名、网关用户编号、令牌编号、模型范围和当前操作。AES-256-GCM 密文保存影子口令及调用密钥，关联数据包含网关源地址、主体和用户名。换密钥时将旧值放入 `NEW_API_PREVIOUS_ENCRYPTION_KEY`，配置新主密钥，逐个主体以新操作 ID 重存当前策略、`quotaDelta=0`，核验后移除旧值。更换网关地址需按实例迁移处理。
- 管理员 Bearer 令牌调用 `GET /api/user/search`、`POST /api/user/`、`GET /api/user/:id`、`POST /api/user/manage`。开通前持久化随机用户名及口令，重试用同一身份。`POST /api/user/login` 返回 `data.access_token` 和 `data.user`，校验身份、普通角色 1 和启用状态 1。只有该会话可列出、创建或更新 `/api/token/`，通过 `POST /api/token/:id/key` 取完整密钥，停用或清空模型时 `DELETE /api/token/:id` 并复查。重新启用会签发新密钥。单个影子账号只维护一个受模型白名单约束的令牌，余额由用户钱包统一管理。网关自己的用户禁用、角色变化和令牌异常会导致拒绝。
- 单实例单 Server 使用同一业务库连接。`new_api_operations` 记录操作 ID、主体、策略、阶段、时间与额度回执。`configure` 在业务事务之外调用，先落盘再发请求。同一操作 ID 必须携带相同主体、开关、模型集合和增量。`pending` 表示尚未完成，`issuing` 表示可能已经发出创建密钥请求，重试先核对令牌列表。明确拒绝可以重试。`done` 重放直接返回，不会重新开启已停用的密钥。
- 增减额度传 `action=add_quota`、`mode=add|subtract` 和正整数 `value`。发送前记录 `adjusting`，收到响应头就保存 `X-Oneapi-Request-Id`。响应正文丢失时用原操作 ID 重试，按 `GET /api/log/self?type=1&request_id=…` 精确核对主体、类型、方向和金额。缺少可靠回执时阻止新授额与模型调用，仍允许单独撤销密钥。管理员需结合时间、用户编号、网关审计和操作 ID 人工核实，确认结果后由维护人员修复对应业务库记录。余额差额可能包含同期消费，无法单独证明操作成功。
- 管理接口超时为 8 秒，拒绝重定向。网关限流按来源 IP 生效，固定版的敏感接口默认 20 次 / 1200 秒，批量开通需按部署容量安排。网关容器关闭调试、错误日志、文件日志和 Docker 标准输出持久化。上线时复核渠道、代理、消费日志、监控与供应商留存设置。备份时暂停写入，协调业务库、执行库、密钥及停机后的整个 `new-api-data` 卷；升级前保留对应镜像和一致恢复点。

## 验证记录

`pnpm exec vitest run packages/new-api` 覆盖模式、脱敏、轮换、并发、重放和不确定写入。`node --import tsx packages/new-api/tests/probe.mjs` 从项目根目录运行单独的 Docker Compose 项目，需要 Docker Compose 和 Node 24。脚本使用本地随机端口、一次性访问令牌、模拟 OpenAI 上游和两个临时卷，结束时清理。固定发行版源码 `0143253591179419b6a1a374ee8e350018dd6c66`，镜像摘要见 [Compose](../../compose.yaml)。

2026-12-29，Docker Desktop Linux amd64，官方网关配独立 SQLite，应用侧使用内存 SQLite。以下为模拟上游实验样本。

| 场景 | 观察 |
| --- | --- |
| 用户开通、并发及重启后重放 | 100000 Quota 仅发放一次，充值日志可用请求 ID 定位。截断一次 +17 的响应正文后重新打开适配器，通过影子账号日志确认一次写入 |
| OpenAI SSE 与 Anthropic 兼容 SSE | `gpt-4o-mini` 模拟输入 20、输出 10，网关每次扣除 5 Quota。OpenAI 请求响应头可关联 `GET /api/log/?type=2&request_id=…`。`/api/status` 报告 `quota_per_unit=500000`，计价按网关实际配置 |
| 余额与访问范围 | 同 ID 的个人和公共账户独立。撤销模型后原密钥访问该模型失败。余额为 0 时两个并发请求均为 HTTP 403。停用后旧密钥返回 401，补额并重新启用后新密钥可用 |
| 低余额并发 | 绕开应用直接请求网关，余额 1 Quota 时并发两个请求均返回 200，各扣 5，余额为 −9。观测值无法作为最大透支界限 |
| 应用与 Pi | 经 Hono 管理入口重放同一授权，Pi 的 OpenAI 与 Anthropic SDK 各完成一次流式调用，各计 30 个原始 Token，网关各扣 5 Quota。原低余额实验的全局门槛为 5000 Quota，模型门槛为 5，实际生效 5000。门槛与单主体并发规则见[模型配置](../model-gateway/README.md) |
| 取消与失败 | 首段后取消，1 秒后查到一条消费记录，扣 5 Quota。模拟上游 429 和 503 时分别收到同状态，本次余额保持不变 |
| 停机与恢复 | 网关停机时余额未知、凭据请求失败。将停机卷复制到新卷，以相同版本重新启动后余额一致，原有效密钥仍可完成调用 |

2027-01-01，Node 24.18.0，固定版网关 v1.0.0-rc.53，`quota_per_unit=500000`。上述[隔离探针](tests/probe.mjs)复验，每行一组，模拟上游每次成功调用报告输入 20、输出 10。

| 入口与条件 | 请求与结算 |
| --- | --- |
| Fioly 主对话，余额 1，默认门槛 1 | 发至网关 1 次，网关返回 HTTP 403 `insufficient_user_quota`。执行记录显示 `model_error`，预留释放，余额 1 |
| Fioly 主对话，余额 1，全局门槛 1，模型门槛 5 | Fioly 返回 `quota_exhausted`，网关推理请求 0 次，预留释放，余额 1 |
| Fioly 附件识读，余额和全局门槛均为 5000 | 首轮扣 5，识读在发送前被拒绝，最终余额 4995 |
| 直测网关短请求，余额 1 | 单次 HTTP 200，扣 5 后余额 −4。另测两笔并发，均为 HTTP 200，合扣 10 后余额 −9 |
| Hono 管理入口，余额 4995，授额 +17 后丢失响应正文 | 新操作停用成功，旧密钥 HTTP 401。原操作重放两次，余额 5012，仍为停用状态 |

[Fioly 模拟适配器回归](../agent/agent.test.ts)另覆盖网关接受单次超额的情形。余额 1，默认门槛 1，模拟扣 5 后余额 −4，第二次被应用拒绝。不同请求的网关预扣结果会变化，实测负余额仅代表该组样本。

真实供应商、长上下文、缓存和推理计价、硬上限、跨版本升级回滚、Pi 到逐任务结算及客户端联调仍需集成验证。完整上游按 AGPLv3 及第 7 条附加要求独立部署，修改版需按许可提供源码并保留署名与项目链接。[许可与署名](https://github.com/QuantumNous/new-api/tree/v1.0.0-rc.53#-license)
