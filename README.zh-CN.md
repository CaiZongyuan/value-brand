# Value Brand

[English](README.md) · **简体中文**

Value Brand 是可独立部署的 Agent 应用模板，首个案例服务于高净值女性社群。

M1.5 提供可部署的 Hono Server、Web、Electron 和 Android 客户端。示例应用 Vivian 支持个人助手、人和 Agent 群聊、社群活动、顾问服务、运营报表、记忆、技能、持续任务与日历确认。

![Vivian 桌面端深色外观，使用演示账号](docs/images/vivian.png)

## 试试这三个流程

| 在客户端 | 体验 |
| --- | --- |
| 助手 | 说「周六想看一个安静的展览」，新建话题后继续，查看记忆和持续任务。 |
| 消息 | 把朋友和活动助手拉进一个群。分享你选定的条件，点名助手时它才回答。 |
| 我的 | 切换中英文与外观。管理员进入管理面板后可核对报名、签到与数据缺失，并在发送顾问回复前审阅。 |

<p align="center">
  <img width="31%" src="docs/images/ux-m2-profile.png" alt="助手宠物和高级控制" />
  <img width="31%" src="docs/images/ux-m2-result.png" alt="私聊查询本人群组" />
  <img width="31%" src="docs/images/ux-m2-insight.png" alt="单次运行的上下文、用量和耗时" />
</p>

## 本地运行

使用 Node.js 24.18 或更高版本、pnpm 11 和 Docker Compose。在仓库根目录执行以下命令。

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
docker compose up -d realtime
pnpm build
pnpm dev
~~~

打开 [本机 Web 应用](http://127.0.0.1:4310)，点击「用户一」「用户二」或「管理员」填入[演示账号](docs/connection-and-auth.md#开发阶段用邮箱和密码)。本地数据保存在 `.data/`。首次生成的 `.env` 使用带标记的开发回显，适合先检查登录和消息。重复运行初始化脚本会沿用已有配置。

要接入真实模型，按下面两种方式之一启动应用。

- 已在本机配置 Pi 自定义模型时，用 `pnpm dev:pi` 启动。Server 从 Pi 的设置与模型配置读取默认提供方、模型和 API Key，支持 OpenAI 兼容与 Anthropic 消息格式。
- 独立配置时，在 `.env` 设置 `MODEL_PROVIDER=openai` 或 `anthropic`，填写 `MODEL_ID`、`MODEL_BASE_URL`、`MODEL_API_KEY`，然后运行 `pnpm dev`。附件中的图片和 PDF 识读需要支持对应内容格式的公网 HTTPS 模型端点。

`MODULES=community` 加载示例社群。使用 `MODULES=empty` 和独立的 `DATA_DIR` 可验证空白模板。网页读取和检索要求 DNS 解析到可信的公网地址。只读 MCP 可通过 `MCP_URL`、`MCP_TOOLS` 和可选的 `MCP_TOKEN` 配置。

## 选择执行位置

1. 在接收任务的设备上登录，进入「我的 → 本机与隐私」，命名设备并开启「允许本机执行」。
2. 打开主对话或独立话题，点顶部「执行位置」，选择服务器、本机或同账号在线设备。选择在本次应用会话内对该对话的新消息生效。
3. 试问「这台手机明天哪些时段有安排？」或在手机选择在线电脑，要求汇总授权目录里的文本。目标设备先确认读取，预览后再决定发送哪些内容。

Web、安卓使用 Worker 与临时 IndexedDB，桌面使用独立的 Electron Utility Process 与 SQLite。设备执行 Pi 循环，模型调用、计量和正式消息仍需连接 Server。开启「允许服务器接续」后，切到后台时可接续普通步骤，本机私有资料仍需原设备确认。群聊、运营和定时任务由 Server 执行。[执行计划与边界](docs/m3-plan.md)

## 下载与升级

当前仓库直接发行 Vivian。桌面和 Android 安装版发现同通道新版本后会提示更新或稍后处理。服务实例不可用时，打开登录页或「我的 → 个人模式」，填写自己的 OpenAI 兼容或 Anthropic 地址、模型和密钥。密钥仅在当前会话使用。供应商需允许来自客户端的跨域请求。个人聊天独立保存在本机，群聊和实例同步需重新连接。

从「我的 → 本机附件缓存」查看当前账号下载和预览的本地副本大小，确认后可清空。缓存上限为 64 MiB、256 个文件。发送照片时可选压缩或原图，语音可试听、取消和播放。[附件与限流](packages/files/README.md)

管理员在群里选择「群投票」，或通过运营助手起草并确认发布。开启活动签到限制时，先在管理面板核销会员预约。活动二维码指向同一实例，成员需同时满足签到和群消息可见范围。主持人可展示实时汇总、提前结束投票并下载会后报告。

[GitHub Releases](https://github.com/CaiZongyuan/value-brand/releases) 面向 Windows x64、macOS Intel 和 Apple Silicon、Linux x64 与 Android。也可以通过 [Actions](https://github.com/CaiZongyuan/value-brand/actions/workflows/release.yml) 构建测试包。在发行版「我的 → 软件更新」中手动检查或打开自动下载，安装前确认重启或进入系统安装器。桌面便携包和 Android 调试包手动安装。[标签、签名、更新与回滚](docs/release.md)

## 个性化与用量

在「我的 → 偏好」选择助手宠物，或新建「晨间简报」「来源核查」「周末安排」技能。宠物按需载入，支持减少动效。[Bloub](https://github.com/meowsora/bloub)

在「我的 → 偏好」中，管理员可直接打开「高级控制」，普通账号连续轻点七次版本号即可解锁。可切换已分配的模型和思考强度，也可以在「工具连接」核对检索来源和 MCP 状态。

- **对话展示**。思考内容和工具调用各有隐藏、折叠、展开三档，默认折叠。在主对话和话题中选「展开」可逐轮阅读模型返回的思考正文。只有摘要、内容受保护或缺少正文时会注明。展示偏好按本机、实例和账号保存。
- **上下文**。点输入框上方的用量，或单独输入 `/context` 并发送。主对话和话题默认打开「内容」，选取轮次后可以搜索指令、输入和回复，展开工具定义、调用参数和结果。试着问「我有几个群」，再搜 `list_my_groups`。在「用量」核对上下文估算和实际计量，在「管理」调整历史条数、暂停记忆或重设起点。
- **待跟进**。点私人对话顶部的铃铛，集中处理待确认操作、异常结果、临近截止的目标和今日任务，可回到原会话或任务。

在「管理面板 → 模型账户」设置个人、公共助手与运营账户的模型范围、启停和月度 Token 限额，设为 0 可阻止新调用。New API 的加权余额独立统计。按实际渠道定价设置准入门槛，单次费用仍可能超过剩余余额。[模型与权限](packages/model-gateway/README.md) · [网关配置和结算验证](packages/new-api/README.md)

### 命令行

~~~sh
pnpm vivian status
pnpm vivian devices --demo user1
pnpm vivian groups --demo user1
pnpm vivian tools --demo user1
pnpm vivian ask "我有几个群？" --demo user1
pnpm vivian search "Node.js 官方文档" --demo user1
~~~

后两条命令会向个人助手发消息，需接入真实模型。访问独立实例可设置 `VIVIAN_SERVER` 和 `VIVIAN_TOKEN`。搜索默认使用 Bing 和 DuckDuckGo。按需配置 HTTPS MCP 服务和只读工具名单。[命令行技能](.agents/skills/vivian/SKILL.md) · [搜索和 MCP](packages/files/README.md)

## 客户端与部署

在 Linux amd64 上使用已发布的镜像时，在仓库目录运行 `VIVIAN_CHANNEL=beta bash deploy/vivian.sh install`。首启按提示配置域名和管理员。后续执行 `bash deploy/vivian.sh update` 更新当前通道，故障恢复和外部存储备份见[自托管指南](docs/self-hosting.md)。

- **Web** 使用 `pnpm build` 生成静态资源，由 Server 提供。开发时也可在另一个终端运行 `pnpm web`。
- **Electron** 使用 `pnpm desktop` 启动。Windows 打包命令为 `node apps/desktop/package.mjs`，输出 `apps/desktop/out/Vivian/Vivian.exe`。用 `Vivian.exe --local-server` 连接本机开发服务，正常启动时可填写独立部署的 HTTPS 地址。
- **Android** 使用 JDK 21 或 Android Studio JBR、Android SDK 37，设置 `JAVA_HOME` 与 `ANDROID_HOME`，在 Web 构建完成后运行 `pnpm android`。调试包输出至 `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`。Vivian 首次启动读取[产品配置](products/vivian.json)中的服务地址。在模拟器上调试本机服务时可手填 `http://10.0.2.2:4310`。正式构建运行 `node apps/mobile/build.mjs release` 并使用自己的发布证书签名。
- **独立部署** 在已有 `.env` 的主机运行 `docker compose up --build -d --wait`。使用 Compose 自带的应用进程时，请先释放 4310 端口。容器内连接模型需要容器可以访问的独立模型端点。生产环境使用独立数据卷，配置 `NODE_ENV=production`、公开 HTTPS 域名、可信来源和首个管理员，参见[账号与实时服务](packages/auth/README.md)。

- **iOS 验证版** 在 Web 构建后执行 `node apps/mobile/ios.mjs`，使用 Mac 打开 [Xcode 工程](apps/mobile/ios/Vivian.xcodeproj)。待验证编译、签名和真机能力。[iOS 指南](apps/mobile/ios/README.md)

手机端从「我的 → 健康摘要」主动选择授权项目，按需读取步数、步行距离或睡眠，确认勾选项后加入私聊草稿，由本人决定是否发送。Android 使用 Health Connect，iOS 使用 HealthKit。

### 用 USB 连接安卓真机

调试包登录页展开服务器设置，填入 `http://127.0.0.1:4310`。在已授权 USB 调试的设备上转发应用和实时服务两个端口。断开 USB 后重连需重新执行。

~~~sh
adb -s SERIAL reverse tcp:4310 tcp:4310
adb -s SERIAL reverse tcp:8000 tcp:8000
~~~

## 工程验证

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono routes
pnpm exec hono request /api/health --trace
pnpm exec hono batch tests/smoke.jsonl --compact
pnpm exec hono batch tests/agent-controls.jsonl --compact
pnpm exec hono batch tests/device-smoke.jsonl --compact
pnpm exec hono snapshot --status-only
pnpm bench --samples 12 --desktop
~~~

设置 `CENTRIFUGO_TEST_DOCKER=1` 运行完整容器测试。Hono CLI 默认加载 `src/index.ts`，每次创建单独的联调数据库。批量断言在一次运行中共享登录态与数据。构建 Web 后可以用 `pnpm exec hono browse / --fill email=user1@example.test` 检查登录页交互。命令与验证步骤详见 [Hono CLI](https://hono.dev/docs/agents/cli)。

## 从这里开始

运行 `pnpm bench --samples 10 --pi` 在一次性账号上测试本机 Pi 供应商，会产生真实模型调用。[性能结果和测量口径](docs/performance.md)

- [PRODUCT.md](docs/PRODUCT.md) 是唯一产品依据，包含用户流程、角色、群聊、记忆、持续任务及 M1.0 至 M1.5 验收场景。
- [ARCHITECHTURE.md](docs/ARCHITECHTURE.md) 规定运行拓扑、模块接口、消息处理、授权与恢复行为。
- [开发计划](docs/development-plan.md) 记录 PM 与子代理的并行分工、Git worktree、集成结果和 M1.5 Ship 视频交付。
- [领域术语](GLOSSARY.md) · [架构决策](docs/adr/) · [开发代理入口](AGENTS.md)
- [跨端验证](docs/client-feasibility.md) · [认证与通信联调](docs/connection-and-auth.md) · [群聊回归检查](docs/group-chat.md)

## 用于另一个领域

在 GitHub 选择 **Use this template** 创建独立仓库。先确定目标领域的用户任务、数据来源和运营指标，再按照[模块分工](docs/ARCHITECHTURE.md#a2-模块分工)规划页面、数据、工具与报表。

开发技能位于 [.agents/skills](.agents/skills/) 和 [.claude/skills](.claude/skills/)，来源与版本见 [skills-lock.json](skills-lock.json)。Git 忽略本地参考源码 `.references/` 和开发工作树 `.worktrees/`。

示例图片来自 Unsplash。[登录页湖景](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [社群展厅](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [许可](https://unsplash.com/license)
