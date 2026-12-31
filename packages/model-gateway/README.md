# Pi 模型目录与用量

Server 启动时读取实例配置。New API 支持[管理员即时同步与定期刷新](../../docs/self-hosting.md#在-fioly-中配置-new-api)。运行中的助手沿用本轮模型和思考强度，每次调用复核授权。跨端共享同一个业务库中的偏好、策略和月度用量。

## 启动配置

- `MODEL_GATEWAY=mock` 使用 Pi 的回显模型，返回 Pi 模拟的 Token 数。兼容 `MODEL_PROVIDER=development` 且未填 `MODEL_ID` 的开发配置。
- `MODEL_GATEWAY=direct` 使用 `MODEL_PROVIDER=openai` 或 `anthropic`，在 Server 设置 `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_ID`。省略模式时保留既有直连行为。没有目录时，单模型按原来的关闭思考方式启动，默认上下文窗口 32768。
- `pnpm dev:pi` 读取当前 Pi 供应商的 `models` 和默认模型。支持 `openai-completions`、`openai-responses`、`anthropic-messages`，按条目读取协议、地址、上下文、输出上限、`reasoning` 和 `thinkingLevelMap`。自定义地址限 HTTPS 或本机 HTTP。密钥可引用服务端环境变量。Pi 的命令型密钥需要先由部署者改用环境变量。
- `MODEL_GATEWAY=new-api` 由应用装配 `createAgent(services, app, openGateway)`。适配器负责凭据、加权 Quota 及操作编号去重。每次模型请求都向它查询当前主体余额和凭据。缺失适配器、余额未知、凭据失败或余额不足时终止请求。直连地址和直连密钥在此模式下不起作用。

直连与网关部署可设置 `MODEL_CATALOG`，值为 JSON 数组。例如下列两个别名需要与部署者实际可用的模型一致。

```dotenv
MODEL_PROVIDER=openai
MODEL_ID=fast
MODEL_CATALOG=[{"id":"fast","label":"Fast","contextWindow":32768,"levels":["off"]},{"id":"reason","label":"Reason","contextWindow":131072,"maxTokens":8192,"levels":["off","low","medium","high"],"thinkingLevelMap":{"off":"none"}}]
```

`MODEL_ID` 可省略，默认取首项。填写时必须出现在目录里。`levels` 支持 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，只填写接口确实支持的级别。也可以使用 Pi 格式的 `reasoning: true` 和 `thinkingLevelMap` 声明能力。扩展档位须在列表或映射中显式声明。值为 `null` 的档位会被排除。通过本机 Pi 导入的 GLM-5.3-Flash 另有独立的 `thinking.type=disabled` 开关，因此未限定 `levels` 时可单独关闭思考。每个条目可用 `api` 单独指定上述三种协议之一。支持自适应思考的 Anthropic 模型可设置 `compat.forceAdaptiveThinking`。修改目录后重启 Server。

网关模式下，`NEW_API_MIN_QUOTA` 设置每次调用前所需的最低网关余额，默认 1。目录条目可设置更高的 `minQuota`。两者均为正整数，按较大值生效。部署者依据实际渠道的定价、倍率和请求上限设置门槛。服务端按付款主体串行准入，取得名额后再查询余额。余额低于门槛时报告 `quota_exhausted`，余额未知时报告 `gateway_unavailable`，两种情况都释放本次 Token 预留。门槛只用于调用前检查，实际费用由网关结算，单次费用超过余额时仍可能透支。

## 分配与核对

管理员在 `/api/admin/model-accounts` 查询账号及其策略版本。没有显式策略时管理员可使用目录内模型，普通账号、社群与运营主体仅可使用默认模型，月度限制为空。管理员第一次提交使用版本 0。后续提交携带最新版本和新的 `operationId`。相同编号和请求返回首次成功的结果，载荷或版本冲突返回 409。网关变更未确认时保留意图并阻止该主体调用，核对网关回执后用相同操作编号和原始参数恢复。`quotaDelta` 仅供网关模式使用。

普通账号在 `/api/agent/settings` 提交 `model` 和 `reasoning`。私聊、个人计划以及群内委托私人助手的调用计入主动委托人。公共活动助手和运营助手分别使用 `community` 与 `operations` 主体。个人偏好失去授权后，下一次执行选择仍获准的首项。`/api/agent/runs/:runId` 使用消息上的原始执行 ID，只允许发起人读取。

显式双助手协作的汇总轮沿用首轮已记录的付款主体和该主体当前有效的策略。成员分开点名多位助手时，各自按常规规则计量。个人偏好与账号配置修改产生 `agent/settings` 变更事件，配置他人时操作管理员收到 `agent/model-accounts`。设备通过 `/api/sync` 补拉变更后重新读取设置。

### 多渠道直连和费用核对

在「管理面板 → 模型账户」添加直连渠道，分别填写协议、上游地址、密钥、模型和价格。客户端选择授权后的模型编号，调用时按该渠道的上游名称发送。修改渠道或定价前已发出的调用按原记录核算。渠道密钥加密保存在业务库中。备份和恢复时同时保留该实例数据目录内的 `model-channels.key`。[直连渠道](channels.ts)

在「费用待核对」中按尝试编号查验供应商或网关账单。已收费时录入回执编号、用量和实际金额，金额留空时按调用时的价格计算。确认未收费时释放预留。重复录入同一回执只生效一次，变更回执或跨调用复用会返回 409。此流程也适用于不限额直连。轻应用请求在断线时复用原调用编号，服务内存仅短暂缓存最近的结果。重启后由持久账本防止重复计费。[核对逻辑](settlement.ts) · [恢复](../agent/model-recovery.ts)

### 图片与 PDF 识读

本人私聊中的助手可以用本次获准的 OpenAI Chat Completions 或 Anthropic Messages 模型识读图片与 PDF。上游模型和渠道需支持相应格式。模拟与 OpenAI Responses 模式可读取文本附件，遇到图片与 PDF 时提示提供文字版。

- 直连要求带密钥的公网 HTTPS 地址，沿用公开地址校验和 DNS 固定。New API 在每次识读前按付款主体取得调用名额、复核余额和获取账户凭据。请求只发往适配器返回的网关地址，禁止重定向。网关不可用、余额不足或撤权时拒绝调用。
- 文件工具只接受当前话题的附件 ID 和可选的文本偏移量。识读请求包含所选文件的内联数据和固定的提取指令。同一次执行翻页复用结果，返回前复核会话与模型授权。
- 每次识读按模型声明的上下文窗口预留输入 Token，输出受剩余月额度、模型上限与 2500 的共同约束。识读独立计量并计入执行总量。调用前被拒绝会释放预留，已发出但用量未知时保留预留待核对。Pi 对话累计量仅用于核对自身请求。

在项目根目录运行 `node --import tsx packages/new-api/tests/probe.mjs` 可复验[本地网关](../new-api/README.md#验证记录)。固定版 New API 配模拟 OpenAI 上游，分别经两种协议识读已上传的 PNG 和 PDF，按字节核对转发内容。样本中两轮 Pi 加一次识读共计 90 个原始 Token、15 Quota，其中识读计 30 个原始 Token。另一次将网关余额和应用门槛均设为 5000 Quota，首轮后余额降至 4995，识读被拒绝且预留释放。实际计价和识读效果取决于所用渠道与模型。

### 月度用量与结算

月度策略按 UTC 自然月、每次请求开始时间统计。`monthlyTokens: null` 表示不限，0 表示停止新调用。每轮在 SQLite 写事务中预留完整 Pi 输入的 UTF-8 字节数加 256 的格式余量，以及受剩余额度约束的最大输出。普通回复输出上限为 2048，开启思考时为 20480，并受模型自身上限约束。输入预留是保守估计，供应商的分词、额外模板和输出限制实现可能产生差异。洞察中的上下文分项按每 3 个 UTF-8 字节约 1 个 Token 估算。

结算使用 Pi 规范化后的原始计量，缓存输入计一次，输出含推理。`usedTokens` 汇总已知用量。取消、断线、崩溃或上游未报告时保留待核对预留，在运行洞察中返回空计量和 `settlement_unknown`。重启后复用执行 ID，受限调用遇到同一轮未确认结果时停止重发。只有 Pi 的累计用量能唯一确定差额时才自动补记。可在 `agent_model_calls` 通过 `runId`、`period`、`state`、`reserved` 核对未决请求。网关接口仅提供余额、配置和凭据，逐请求的上游账单核对需查网关记录。`remainingQuota` 始终独立读取，直连、模拟及未知余额均为空。
