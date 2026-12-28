# 联网检索和只读 MCP

## 服务端配置

`WEB_SEARCH_PROVIDERS` 按逗号分隔，默认 `bing,duckduckgo`。可单独设置 `bing` 或 `duckduckgo`，也可以互换顺序。只识别这两个名称，空值或没有有效项时停用 `web_search`。搜索只发送公开关键词。每个来源最多等 5 秒，连接失败、限流或缺少可用网址时才对下一个来源发送同一查询。取消或撤权会终止操作。

`web_search` 返回 `source` 和最多 5 条 `{ title, url, snippet }`，回退时另有 `failures`。摘要由搜索服务提供。`read_webpage` 返回 `{ source, text, truncated }`，其中 `source` 是最终网址。每次跳转重新解析并固定公网地址，最多 3 次跳转，正文响应上限 1 MiB，结果受 Agent 的 24,000 字节上限约束。

部分代理将域名映射到 `198.18.0.0/15`。仅当全部 DNS 记录都落在此网段时，固定的 HTTPS 搜索 GET 才接受这些地址，仍校验证书和主机名。Bing RSS 的区域跳转只接受相同查询的 `cn.bing.com/search`，请求地址由服务端重新构造。普通网页、模型和 MCP 遇到代理保留地址会拒绝连接，需使用能解析到公网地址的来源。

MCP 默认关闭。服务端用 `MCP_URL` 指定一个受信任的 HTTPS Streamable HTTP 端点，要求标准端口、无用户信息、查询参数或片段。`MCP_TOOLS` 列出允许的工具名，逗号分隔，最多 20 个。`MCP_TOKEN` 可选，配置后仅作为该端点的 Bearer 令牌。请为该服务授予只读权限，`readOnlyHint` 是服务声明。

个人助手在本人私聊中用 `mcp_list({})` 查看工具名、简单参数类型和必填字段。每次 `mcp_query` 都重新发现工具，要求允许名单命中、`readOnlyHint=true`、无破坏性声明，且可同步查询。每次操作总限时 10 秒，发现最多 3 页，查询最多 16 个标量参数、合计 4096 字节。服务凭据、原始远端参数描述和默认值均由适配器隔离。

以 Microsoft Learn 的公开资料为例，可将 `MCP_URL` 设为 `https://learn.microsoft.com/api/mcp`，`MCP_TOOLS` 设为 `microsoft_docs_search`，清空 `MCP_TOKEN`。查询样例如下。

```json
{"tool":"microsoft_docs_search","arguments":{"query":"What is Azure App Service?"}}
```

## 状态与复验

登录后 `GET /api/tools/status` 返回 HTTP 200。如启用 MCP，接口实时执行发现，最多两个并发检查。匿名为 401，超过检查并发为 429。

```json
{"searchProviders":["bing","duckduckgo"],"mcpTools":["microsoft_docs_search"],"mcpStatus":"ready"}
```

`searchProviders` 表示配置顺序，连通性以实际搜索为准。`mcpTools` 仅含本次发现的获准只读名称。`mcpStatus` 取值为 `disabled`（未配置）、`invalid`（配置不完整或无效）、`ready`（已发现）、`empty`（没有符合条件的工具）、`blocked`（访问策略拒绝）、`unauthorized`（外部认证失败）、`timeout`（超时）或 `unavailable`（其他连接或协议错误）。

在仓库根目录执行以下命令。Hono 使用隔离的内存测试应用，`x-user` 是测试身份。Vitest 使用模拟网络。最后一条命令会实际访问配置的搜索来源和公开的 Microsoft Learn 网页及 MCP，进程内覆盖 MCP 配置并清除继承的 MCP 令牌。它按工具报告首次和同进程第二次执行耗时，各次独立建连。将 `WEB_SEARCH_PROVIDERS` 设为 `duckduckgo,bing` 可在首选来源限流时观察回退。

```powershell
pnpm exec hono --help
pnpm exec hono request /api/tools/status packages/files/test/app.ts -H 'x-user: alice'
pnpm exec vitest run packages/files packages/agent
node packages/files/test/live.ts
```
