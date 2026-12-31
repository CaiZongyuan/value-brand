<a id="value-brand"></a>
<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="products/fioly/desktop/linux-dark.png" />
    <img src="products/fioly/desktop/linux-light.png" width="80" height="80" alt="" />
  </picture>
  <br />fioly
</h1>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**Fioly** 是基于 **Value Brand** 模板的可自托管 AI 助手应用。你可以在手机上请个人助手 **Fio** 规划旅行，回到电脑接着聊，再把行李清单存到手机上离线使用。两台设备都离线时，服务端仍会按计划执行任务。

[下载 v0.7.0](#下载与升级) · [本地运行](#本地运行) · [自托管](#客户端与部署) · [使用此模板](https://github.com/CaiZongyuan/value-brand/generate)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/fioly-zh-dark.webp" />
  <img src="docs/images/fioly-zh-light.webp" width="100%" alt="Fioly 0.7.0 演示界面，Fio 的时光花园、最近话题和一项待确认事项" />
</picture>

## 下载与升级

| Fioly v0.7.0 | 下载 |
| --- | --- |
| Android ARM64 | [APK 安装包](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Android-v0.7.0.apk) |
| Windows x64 | [安装程序](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Windows-x64-v0.7.0.exe) |
| Linux x64 | [AppImage](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Linux-x64-v0.7.0.AppImage) |

[本版更新说明](https://github.com/CaiZongyuan/value-brand/releases/tag/v0.7.0) · [SHA-256 校验值](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/SHA256SUMS) · [最新正式版](https://github.com/CaiZongyuan/value-brand/releases/latest)

**从 Vivian 升级**。在正式安装版打开「我的 → 软件更新」。安装包沿用 `Vivian-` 文件名前缀，方便旧版识别更新。Fioly 沿用桌面数据目录和 Android 包名，已自定义的助手名也会保留。桌面便携版和 Android 调试版需手动安装。[签名与更新机制](docs/release.md#客户端更新行为)

**首次使用**。在登录页核对服务地址，使用该实例的账号登录，或通过邀请注册。Web 用户直接打开实例的 HTTPS 地址。

**个人模式**。填写允许客户端直连的 OpenAI 兼容或 Anthropic 接口地址、模型名和密钥。该模式的对话历史保存在本机，密钥只在本次会话中使用。

macOS Intel 和 Apple Silicon 已通过打包演练，正式版等待 Apple 签名与公证。iOS 提供 Xcode 验证版。[macOS 构建记录](https://github.com/CaiZongyuan/value-brand/actions/runs/52904738593) · [iOS 编译指南](apps/mobile/ios/README.md)

## 把回复变成清单

先问 Fio **「去京都五天，要带什么？帮我列一份清单。」**

1. **保存到本机**。在清单下方点「保存到应用」。进入「应用」可以重命名、增删条目和导入导出 JSON，每份清单最多 100 项。
2. **离线打包行李**。在同一台设备上打开清单，装好一件就勾一件。手机或桌面安装版断网启动时，如果上次的本机会话仍然有效，可以在登录页点「离线打开本机应用」。
3. **分享选中的条目**。如果实例支持分享，点「分享清单」。选「清单模板」，朋友可以另存一份自己用。选「进度快照」，朋友可以查看分享时的勾选状态。

持有链接并登录同一实例的人可在 7 天内打开。你可以在「应用 → 清单链接」提前撤回，接收者已经保存的副本仍然可用。

## 试试这四个流程

| 入口 | 可以试什么 |
| --- | --- |
| 助手 | 打开「装扮花园」，把雪山和湖畔叠在一起。点铃铛查看待确认事项，回到发起任务的对话。 |
| 消息 | 邀请朋友和活动助手一起看展。在群里用 @ 选中活动助手，询问周六下午的余票。 |
| 服务 | 把需求转给真人顾问，发送前逐项确认摘要、引用和附件。 |
| 我的 | 管理记忆、技能、音色和外观。管理员还可以邀请会员、分配模型和核对活动签到。 |

社群管理员还可以在群里发起投票，限定已签到会员参与，展示实时汇总并下载会后报告。[社群服务与管理面板](docs/PRODUCT.md#p7-高净值社群与管理面板)

## 本地运行

准备 Node.js 24.18 或更高版本和 pnpm 11。在仓库根目录执行以下命令。

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
pnpm build
pnpm dev
~~~

打开 [本机 Fioly](http://127.0.0.1:4310)，点「用户一」填入开发账号，再点「登录」。发条消息即可看到开发回显。还没配置模型时，可以先试「应用 → 新建清单」，或用另一个浏览器配置文件登录「用户二」测试邀请。[开发账号](docs/connection-and-auth.md#开发阶段用邮箱和密码)

初始化脚本首次运行时创建 `.env`，再次运行时沿用已有配置。开发模式在一个进程里提供 Web、API 和 SSE，本地数据保存在 `.data/`。需要测试旧版 WebSocket 时，在新目录使用 `node scripts/setup.mjs --centrifugo` 并运行 `docker compose up -d realtime`。已配置旧版密钥的实例可用 `docker compose --profile legacy-realtime up -d` 启动两个服务。

### 接入模型

切换供应商前先停止开发服务，再选择一种方式启动。

- **使用本机 Pi 配置**。运行 `pnpm dev:pi`，读取 Pi 设置中选定的默认自定义供应商和模型。
- **服务端直连**。在 `.env` 将 `MODEL_PROVIDER` 设为 `openai` 或 `anthropic`，填写 `MODEL_ID`、`MODEL_BASE_URL`、`MODEL_API_KEY`，再运行 `pnpm dev`。识读图片和 PDF 需要支持相应格式的公网 HTTPS 模型端点。
- **使用 New API 网关**。按指南接入网关，再到「管理面板 → 模型账户」配置渠道、同步目录并分配模型。[网关接入](docs/self-hosting.md#在-fioly-中配置-new-api) · [模型与用量](packages/model-gateway/README.md)

由选定设备读取公开 HTTPS 网页并搜索，默认使用 Bing 和 DuckDuckGo。在「应用 → 本机插件」连接只读 MCP，令牌只保存在该设备内存中。[搜索和 MCP](packages/files/README.md#设备上的搜索与-mcp)

## 选择执行位置

在私人对话中点「执行位置」，选择本机、服务器或另一台在线设备。选择对本次应用会话中该对话的新消息生效。例如，要在电脑上问「我手机的日历里，明天哪些时段有安排？」，先在手机的「我的 → 偏好 → 本机与隐私」开启「接收我的其他设备委派」。在手机上预览结果后，再确认要发送的内容。

连接实例时，模型调用、计量、排期和消息投递经过服务端。Web 和手机使用 Worker 与临时 IndexedDB，桌面使用独立的 Electron 进程与 SQLite。开启「允许服务器接续」后，设备退到后台时可交由服务端继续符合条件的步骤。本机私有资料仍需原设备确认。查价任务使用本人指定的设备，社群查票使用管理员配对的电脑。[社群查票设备](docs/self-hosting.md#社群查票设备)

## 个性化与用量

- **助手与技能**。在「我的」里给 Fio 改名、换伙伴，或创建「晨间简报」「来源核查」「周末安排」等技能。伙伴按需加载，支持减少动效。[Bloub](https://github.com/meowsora/bloub)
- **高级控制**。管理员可以直接开启，普通会员在「我的 → 偏好」连续轻点七次版本号即可解锁。选择获准的模型和思考强度，在「工具连接」核对可用工具，在「对话展示」分别设置思考和工具调用的显示方式。
- **上下文**。点输入框上方的用量，或单独发送 `/context`。选择一条回复，逐轮查看输入、输出和工具结果。试着问「我有几个群」，再搜 `list_my_groups`。「用量」展示估算和实际计量，「管理」可调整历史条数、暂停记忆或重设起点。
- **模型账户**。管理员可以为会员、社群公共助手和运营账户分配模型和月度 Token 限额。限额设为 0 可阻止新调用。New API 独立计算加权余额和准入门槛。[网关结算](packages/new-api/README.md)

### 听写与实时对话

手机长按空输入框说话，松开发送，上滑取消，右滑转成可编辑草稿。已有文字或附件时，松开只更新草稿。桌面端按住麦克风或 **Alt + S** 听写，松开完成。点空输入框旁的波形键进入实时通话。录音附件在加号菜单里。

Fioly 默认朗读私人对话中的新回复。点对话顶部的扬声器可以关闭自动朗读。到「我的 → 偏好 → 音色与朗读」选 Katy 或 Rick，也可以点「新增音色」录音或上传音频。文件上限为 8 MiB，建议使用 5–8 秒的单人语音。保存前试听并核对前 20 秒的转写。自建音色仅本账号可用。[语音交互](docs/voice-research.md)

<details>
<summary>配置本机语音识别与合成</summary>

请在 HTTPS 或回环地址授权麦克风，并安装对应语言的语音包。开发版可使用浏览器的本机识别包。要打包 TinyASR，先准备 WebAssembly 和语言资源，再将 `VALUE_BRAND_SPEECH_RUNTIME` 指向 Speech Runtime 工程根目录，运行 `pnpm build` 或 `pnpm web`。[Speech Runtime Web SDK](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md#opt-in-tinyasr-recognition)

Android 正式版内置本机语音合成。其他客户端可由服务端提供 NeuTTS Mini 1。将 `katy.wav`、`rick.wav` 和两段录音共用的 `transcript.txt` 放在实例数据目录下的私有 `voices/` 目录，或用 `VALUE_BRAND_VOICE_DIR` 指定位置。在模型的 Python 环境下运行 `python scripts/serve-neutts.py /path/to/neutts-mini-1/app.py`。启动 Fioly 前设置 `VALUE_BRAND_NEUTTS=1`。脚本开启 `NEUTTS_MIXED_SPEECH=1`，在 `http://127.0.0.1:7860/api/tts` 接收 multipart 请求并返回 WAV。更换预置录音后重启两个服务。[语音资源与许可](docs/release.md#推出版本)

</details>

## 客户端与部署

在 Linux amd64 主机上准备 Docker 和 HTTPS。在仓库根目录运行 `bash deploy/vivian.sh install` 安装最新稳定版，或运行 `bash deploy/vivian.sh install v0.7.0` 指定版本。按提示输入站点 HTTPS 地址、首位管理员邮箱和密码。新装优先使用镜像内置的 SSE，v0.7.0 等旧镜像自动启用 Centrifugo。若 `bash deploy/vivian.sh status` 显示 `REALTIME=centrifugo`，除 App 端口（默认 4310）外，还需将 `/connection/websocket` 转发到 WebSocket 端口（默认 8000）。运行 `bash deploy/vivian.sh update` 升级时沿用原通知通道。[自托管与恢复](docs/self-hosting.md) · [服务端镜像](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)

从源码部署时，配置 `.env` 并预留回环端口 4310。构建镜像后先在持久化数据卷中初始化首位管理员，再启动服务。验证登录与真人通信后即可接入模型。[源码 Compose 步骤](docs/self-hosting.md#从源码运行-compose) · [账号与实时服务](packages/auth/README.md)

先构建 Web 客户端。安装版首次打开时使用[预设服务地址](products/vivian.json)，可在登录页修改。

| 平台 | 本地构建 |
| --- | --- |
| Web | `pnpm build` 生成由 Hono 提供的静态客户端。另开终端运行 `pnpm web` 启用热更新。 |
| Electron | 运行 `pnpm desktop`。用 `pnpm package:desktop` 打包 Windows 或 Linux 便携版。Windows 本地联调使用 `apps/desktop/out/Vivian/Fioly.exe --local-server`。 |
| Android | 将 `JAVA_HOME` 指向 JDK 21 或 Android Studio JBR，`ANDROID_HOME` 指向包含 API 37 的 SDK，运行 `pnpm android`。模拟器地址为 `http://10.0.2.2:4310`。正式构建使用 `node apps/mobile/build.mjs release` 并用自己的证书签名。 |
| iOS 验证版 | 运行 `pnpm ios`，使用 Mac 打开 [Xcode 工程](apps/mobile/ios/Vivian.xcodeproj)。[编译与签名](apps/mobile/ios/README.md) |

### 用 USB 连接安卓真机

将 `SERIAL` 换成 `adb devices` 列出的设备 ID。在调试包登录页填入 `http://127.0.0.1:4310`。断开 USB 后重连需重新转发两个端口。

~~~sh
adb -s SERIAL install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
adb -s SERIAL reverse tcp:8000 tcp:8000
~~~

手机端从「我的 → 健康摘要」预览 Health Connect 或 HealthKit 提供的步数、距离和睡眠时长。确认勾选的字段后再加入私聊草稿。「本机附件缓存」可查看和清除当前账号的本地副本。[附件存储和限额](packages/files/README.md)

### 命令行

~~~sh
pnpm fioly status
pnpm fioly devices --demo user1
pnpm fioly groups --demo user1
pnpm fioly tools --demo user1
pnpm fioly ask "我有几个群？" --demo user1
pnpm fioly search "Node.js 官方文档" --demo user1
~~~

最后两条命令会向私人对话发消息，需要接入真实模型。连接远程实例时，可以设置 `VIVIAN_SERVER` 和 `VIVIAN_TOKEN` 使用已有会话。[命令行技能](.agents/skills/vivian/SKILL.md)

## 工程验证

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono --help
pnpm exec hono request /api/health --trace
pnpm smoke
pnpm exec hono batch tests/light-app-shares.jsonl --compact
~~~

每次调用 Hono CLI 都使用独立的临时数据库，同一批请求共享会话和数据。设置 `CENTRIFUGO_TEST_DOCKER=1` 可运行实时通信容器测试。[完整 CI 检查](.github/workflows/ci.yml) · [Hono CLI](https://hono.dev/docs/agents/cli)

## 用于另一个领域

在 GitHub 选择 [Use this template](https://github.com/CaiZongyuan/value-brand/generate) 创建独立仓库。`MODULES=community` 加载 Fioly 社群服务，使用 `MODULES=empty` 和独立的 `DATA_DIR` 可体验空白模板。发布自己的客户端时，编辑空白产品配置，在各构建阶段统一设置 `VALUE_BRAND_PRODUCT=blank`。[配置品牌与签名](docs/release.md#选择构建产品) · [模块分工](docs/ARCHITECHTURE.md#a2-模块分工)

## 从这里开始

- [产品范围](docs/PRODUCT.md#p8-模板与版本范围) · [验收场景](docs/PRODUCT.md#p9-验收时还要试什么) · [技术架构](docs/ARCHITECHTURE.md) · [架构决策](docs/adr/) · [术语表](GLOSSARY.md)
- [开发计划](docs/development-plan.md) · [跨端验证](docs/client-feasibility.md) · [群聊回归](docs/group-chat.md) · [发版流程](docs/release.md)
- [性能测量](docs/performance.md) · `pnpm bench --samples 12 --desktop` 测量已构建的客户端。`pnpm bench --samples 10 --pi` 会向已配置的模型发送计费请求。
- [开发代理入口](AGENTS.md) · [开发技能](.agents/skills/) · [Claude 技能](.claude/skills/) · [技能版本](skills-lock.json)

界面使用 [UI SDK](https://ui-sdk.dev) 和 [Kubai Line 图标](https://icons.kubai.design/)。示例图片来自 Unsplash。[登录页湖景](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [社群展厅](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [许可](https://unsplash.com/license)
