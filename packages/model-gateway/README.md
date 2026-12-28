# Pi 模型目录与用量

Server 启动时读取一次配置。每次执行按账号选定一个模型和思考强度，工具往返沿用该选择。跨端共享同一个业务库中的偏好、策略和月度用量。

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

`MODEL_ID` 可省略，默认取首项。填写时必须出现在目录里。`levels` 只填写接口确实支持的级别。可以使用 Pi 格式的 `reasoning: true` 和 `thinkingLevelMap` 声明能力，值为 `null` 的级别会被排除。每个条目可用 `api` 单独指定上述三种协议之一。支持自适应思考的 Anthropic 模型可设置 `compat.forceAdaptiveThinking`。修改目录后重启 Server。

## 分配与核对

管理员在 `/api/admin/model-accounts` 查询账号及其策略版本。没有显式策略时管理员可使用目录内模型，普通账号、社群与运营主体仅可使用默认模型，月度限制为空。管理员第一次提交使用版本 0。后续提交携带最新版本和新的 `operationId`。相同编号和请求返回首次成功的结果，载荷或版本冲突返回 409。网关变更未确认时保留意图并阻止该主体调用，核对网关回执后用相同操作编号和原始参数恢复。`quotaDelta` 仅供网关模式使用。

普通账号在 `/api/agent/settings` 提交 `model` 和 `reasoning`。私聊、个人计划以及群内委托私人助手的调用计入主动委托人。公共活动助手和运营助手分别使用 `community` 与 `operations` 主体。个人偏好失去授权后，下一次执行选择仍获准的首项。`/api/agent/runs/:runId` 使用消息上的原始执行 ID，只允许发起人读取。

月度策略按 UTC 自然月、每次请求开始时间统计。`monthlyTokens: null` 表示不限，0 表示停止新调用。每轮在 SQLite 写事务中预留完整 Pi 输入的 UTF-8 字节数加 256 的格式余量，以及受剩余额度约束的最大输出。普通回复输出上限为 2048，开启思考时为 20480，并受模型自身上限约束。输入预留是保守估计，供应商的分词、额外模板和输出限制实现可能产生差异。洞察中的上下文分项按每 3 个 UTF-8 字节约 1 个 Token 估算。

结算使用 Pi 规范化后的原始计量，缓存输入计一次，输出含推理。`usedTokens` 汇总已知用量。取消、断线、崩溃或上游未报告时保留待核对预留，在运行洞察中返回空计量和 `settlement_unknown`。重启后复用执行 ID，受限调用遇到同一轮未确认结果时停止重发。只有 Pi 的累计用量能唯一确定差额时才自动补记。可在 `agent_model_calls` 通过 `runId`、`period`、`state`、`reserved` 核对未决请求。网关接口仅提供余额、配置和凭据，逐请求的上游账单核对需查网关记录。`remainingQuota` 始终独立读取，直连、模拟及未知余额均为空。
