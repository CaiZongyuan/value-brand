# Value Brand 技术架构

**目标版本为 M4–M5。** [PRODUCT.md](PRODUCT.md)定义产品行为与验收，本文件规定实现这些行为所需的模块接口、数据归属和恢复语义。接口名称是各工作树对齐用的设计目标。已完成的实验见[跨端验证](client-feasibility.md)和[认证与通信验证](connection-and-auth.md)。

## A1 运行拓扑

M3 在同账号的终端中增加 Pi 执行器。Web 与 Capacitor 采用 Worker 和 IndexedDB，Electron 采用 Utility Process 与 SQLite。支持本机运行的客户端默认将私人对话交给当前设备。通过 [设备协议](../packages/contracts/device.ts) 与现有 Hono 实例逐轮交互，Server 负责授权、调用模型、计量和投递，设备驱动工具循环。设备凭证留在宿主，独立执行进程只收到当次工作和获准的调用结果。下图为服务端执行路径。

模型服务支持开发模拟、显式直连与可选 New API 网关。网关独立运行，管理令牌和调用密钥仅存在于服务端。[决策记录](adr/0012-model-access.md)

通道配置通过 Hono 的管理员接口调用服务端固定的 New API 源。独立控制台使用单独的 HTTPS 域名。控制台链接和内部网关地址分别配置。同步器将当前可用聊天模型映射为实例模型目录，持久化上次成功快照与同步偏好，原子更新选择与授权查询，按账号发送设置变更提示。仅在配置渠道权限时开放渠道管理操作。渠道写入与用户、额度管理使用独立的限权令牌。

一个独立 Server 是账号、持久数据、授权和 Agent 调度的归属单位。起步部署为同机的两个进程。Hono 承载应用，Centrifugo 负责在线通知。一个人的助手由状态和配置定义，空闲时释放执行资源。模型由 Server 调用外部提供方。

~~~mermaid
flowchart TB
    Web[Web] --> Client[React 应用与共享客户端]
    Desktop[Electron] --> Client
    Mobile[Capacitor Android] --> Client
    Mobile --- Device[Kotlin 设备工具]
    Client -->|HTTPS 命令与同步| Hono
    Realtime -->|WSS 变更提示| Client
    subgraph Instance[独立 Server]
        Hono[Hono 5 与 Better Auth] --> Domain[业务模块与授权]
        Domain --> DB[(SQLite 业务数据)]
        DB --> Dispatch[待发事件与调度]
        Dispatch --> Realtime[Centrifugo]
        Dispatch --> Runner[Pi Durable]
        Runner --> State[(SQLite 执行状态)]
        Runner -->|受控工具与结果| Domain
        Runner --> VM[按需 QuickJS]
    end
    Runner -->|Pi AI| Model[外部模型]
~~~

- **部署**。pnpm workspace 管理 TypeScript 工程。Docker Compose 启动 Node.js 24 与 Centrifugo 单节点内存引擎。用持久卷保存实例标识、数据库和附件。外部用一个 HTTPS 域名，`/connection/websocket` 指向 Centrifugo，业务请求和 Web 资源交给应用。发布接口只给 Server 使用。
- **配置**。每一套实例独立持有 Better Auth、实时连接签名、发布及模型凭据。公开配置只有实例标识、展示名、协议版本、登录方式和品牌。客户端使用固定或手填地址连接，Web 默认同源。切换实例时停止旧订阅并撤下旧视图。
- **恢复**。应用启动先执行数据库迁移，再恢复待发事件、未结束的执行和到期计划，最后开放就绪检查。停机前停止领取新任务并关闭 Harness。备份时协调业务库、执行库和附件的同一恢复点。重启后的跨库一致性依赖稳定请求 ID 与对账。

## A2 模块分工

产品构建配置固定客户端安装身份、品牌和受信更新仓库。服务实例仅声明协议、软件版本和已开放能力。个人模式独立于实例会话，凭据留在该设备，用户显式选择后才直连模型。设备缓存按实例和账号分区，受保护内容先在线复核权限再复用。

桌面客户端从受信仓库的 GitHub Releases 列表按目标平台与通道选择版本。Windows 与 Linux 安装版内置 Ed25519 更新公钥，先验签原始 YAML 清单，再由 electron-updater 校验安装包的 SHA-512。有 Windows 发布者身份的安装版同时要求 Authenticode。macOS 沿用系统签名验证。Android 按版本隔离 APK，校验包名、版本码、发行证书、系统版本和架构。每次安装建立独立的 PackageInstaller 会话，向系统写入时复核字节数及 SHA-256，匹配后提交会话并调起系统确认。取消和失败时释放会话。平台可独立选择，同一标签仅公开通过完整性验证的整组产物。

文件内容使用实例的持久卷或私有 S3 兼容存储，优先验证 RustFS 和 Cloudflare R2。SQLite 维护附件 ID、权限、配额和迁移记录。原有上传、下载和历史附件链接兼容。限流与压缩按资源类型、账号和实际字节数执行。

协作实验优先验证带版本的投票声明、宿主渲染、受限操作和个人同步游标。业务写入与待发通知一并提交。成员资格、可见区间、截止时间和重试由服务端判定。共享页面只读取授权投影。实验依据、资源数据和最终实现见[交付计划](m4-m6-plan.md)。

[模型与运行信息](../packages/contracts/agent.ts) 和 [网关适配](../packages/contracts/gateway.ts) 是共享契约。客户端通过 Hono 读取设置、本人运行信息和管理员可见的脱敏汇总。宠物与图表按需载入。原生能力由 Capacitor 桥接，健康数据仅经本人确认才能进入聊天。

目录按首个使用场景逐步建立。客户端只能通过共享契约与 Server 交换数据。领域模块的装配位置在应用入口，核心代码只依赖公开接口。

| 建议位置 | 对外接口与约束 |
| --- | --- |
| `apps/web`、`apps/desktop`、`apps/mobile` | 启动同一 React 应用，提供各宿主的安全存储、网络、文件、通知与设备操作适配器 |
| `packages/ui`、`apps/web` | UI SDK、共享样式组件、Kubai Line、Tailwind CSS 4。共享会话、群、任务和管理面板。窄屏与桌面改变导航布局 |
| `packages/contracts` | 定义运行时可验证的请求、事件、返回值与错误类型。各端从此处消费协议，协议变更附兼容性用例 |
| `packages/client-runtime` | 连接、登录态、草稿、待发队列、变更游标、重连和本机缓存。页面调用界面行为，连接状态统一维护 |
| `apps/server` | Hono 入口、Better Auth 挂载、模块装配、SQLite 迁移、生命周期与健康检查 |
| `packages/messaging` | 接收消息、确认成员资格、记录变更、解析唤醒目标、取得可见历史和投递结果 |
| `packages/agent` | 将业务任务转换为 Pi 提交，运行模型、工具及审批，恢复旧执行。对外暴露提交、观察、停止和回答操作 |
| `packages/memory`、`packages/skills` | 记忆召回、纠正、撤回、技能版本与授权。所有读写都携带应用提供的作用域 |
| `modules/community` | 管理顾问、用户分组、权益、活动、报名、服务请求和只读指标。公开页面、工具、知识和迁移注册项 |

业务模块清单提供稳定 ID、版本、迁移、页面入口、管理视图、工具及指标。以模块 ID 为名称前缀。启动时检查重复注册和缺失依赖。停用模块时撤下入口和工具，关联计划显示暂停原因，保留其数据。空白配置应通过独立构建、全新建库、登录和聊天测试。[模块选择的原因](adr/0009-domain-modules.md)

### 客户端适配

三端的视觉契约由 [tokens.css](../packages/ui/tokens.css) 定义。组件从 [controls.tsx](../packages/ui/controls.tsx) 和 [Kubai Line 图标](../packages/ui/icons.tsx) 取用，业务模块只定义场景布局与组合。以 4px 为间距单位，嵌套圆角取外层半径减内缩距离，下限 4px。连续圆角按渲染引擎能力启用，胶囊和圆形保持圆弧。界面文案通过 [语言入口](../packages/ui/i18n.ts) 在渲染时选择，时间和数字复用同一地区设置。

- React 19 + Vite 产物由 Web、Electron 和 Capacitor 加载。UI SDK 提供行为，项目组件层集中定义样式与变体。复用登录、列表、输入框、Markdown、工具卡和任务页。在 UI 测试中用 `createAgent` 检查控件标签、动作与确认。应用的模型工具由 Server 另行授权。
- 客户端按设备保存界面预设 `vb-preset`（`garden` 或 `classic`），与明暗设置 `vb-theme` 独立。[预设样式](../apps/web/presets.css) 在根元素覆盖共享视觉变量，弹窗与页面共享当前光色。光线选择只保留到退出当前工作区。
- 花园首页与主对话共用会话 ID、输入组件和草稿。四个时段共享透明 WebP 花枝，CSS 控制景深与摆动。首页与聊天顶栏的绒糖使用 Bloub 预渲染表情，其他形象和形象设置复用原播放器。静置、后台、遮挡和减少动效统一控制动画与换景计时器。Android 的 `updateAppearance` 可用 `bottom` 指定底部系统栏背景，省略时沿用单色背景。
- Electron 渲染进程开启上下文隔离和沙箱。预加载层只公开声明过的原生操作。Android 使用 Capacitor 插件接入 Kotlin。宿主加载随应用发布的界面，远端实例只提供应用数据和受支持的配置。
- 客户端将会话材料交给 Web 安全 Cookie 或原生安全存储适配器。草稿和缓存以实例、账号、会话区分。账号切换使旧请求失效，迟到的异步结果只能被匹配的登录会话接收。
- Android 在键盘可见时由一个适配器处理窗口缩放与安全区，测试中文输入法、返回手势、附图、长列表滚动和弱网恢复。设备推送携带最少唤醒信息，恢复后通过业务接口取消息。

### 本机语音

Vivian Android ARM64 通过 Capacitor 的 VivianSpeech 直接调用 NeuTTS Mini 1，端侧分支在读取实例语音能力前选定。打开音色或通话、发送待朗读消息时准备 Q8 模型和当前音色，按语言复用。音色编码器在新增音色时解包。JNI 按 24 kHz PCM16 分块返回，Web Audio 顺序调度，预取下一句。取消信号到达合成回调，应用退到后台时释放模型。自建音色在本机编码，按实例地址、实例 ID 和账号隔离保存编码文件与原文。手机语音引擎关闭遥测。[原生插件](../apps/mobile/android/app/src/main/java/com/valuebrand/app/SpeechPlugin.kt) · [端侧合成](../apps/mobile/android/app/src/main/cpp/speech.cpp) · [语音路由](../apps/web/speechService.ts)

Web、Electron 和 Capacitor 共用语音会话。构建时可指定 Speech Runtime，Vite 仅发布 Web SDK、WASM 和已准备的 TinyASR 语言资源。客户端按语言从同源载入，SDK 验证模型与识别 Worker。AudioWorklet 采集单声道音频并转换为 16 kHz，按 100 ms 分块顺序交给 Worker，积压超过三秒时结束采集。未打包对应语言时仅接受浏览器确认已安装、支持 `processLocally` 的识别器。[资源装配](../apps/web/speechAssets.ts) · [采集](../apps/web/tinyAsr.ts)

实时对话复用 A4 的消息提交、去重、执行位置与补拉。常规稳定文字后等待 550 ms。TinyASR 检测到明确语音、持续安静 600 ms 且识别未积压时请求最终转写。已有停顿的稳定结果再等待 80 ms，临时结果会推迟提交。通话中的增量正文可在逗号等停顿处开始播报。按回执消息 ID 与助手的 `replyTo` 关联本轮。临时插话暂停当前音频，撤回后恢复，确认新句后停止上一轮。静音只释放采集，退出时同时取消播报和待发送计时器。[话轮控制](../apps/web/VoiceChat.tsx) · [调研记录](voice-research.md)

实例设置 `VALUE_BRAND_NEUTTS=1` 且成功加载私有目录的 Katy、Rick 样本和原文后声明 `capabilities.neuTts`。私人助手分句提交可见正文和音色 ID。Hono 从预置目录或当前账号的 `speech_voices` 取得参考音频与原文，按原文判定参考语言，通过 multipart 请求交给宿主回环地址的常驻 NeuTTS Mini 1 服务。自建样本在客户端转成 24 kHz 单声道 PCM16 WAV，服务端复核格式、时长和归属。客户端取消时中止请求、停止播放并回收音频 URL。[合成接口](../apps/server/speech.ts) · [新增音色](../apps/web/VoiceSample.tsx) · [播放队列](../apps/web/localSpeech.ts)

桌面和普通 Web 使用窗口内的 Alt + S 和指针手势，长按阈值为 320 ms。Android、iOS 与窄屏触控 Web 使用指针捕获，按住 280 ms 开始听写，松手时按位移选择发送、取消或编辑。仅空草稿可在识别完成后自动走原有发送路径。输入框的声波按 100 ms PCM 块的均方根能量平滑变化，浏览器内置识别器使用语音起止事件。通话页以播放器的发声事件驱动宠物，字幕开关独立于合成。自动朗读只匹配本窗口发送回执及对应回复，页面隐藏和切换会话时注销待播目标。[手机输入](../apps/web/PhoneInput.tsx) · [听写](../apps/web/VoiceInput.tsx) · [通话](../apps/web/VoiceCall.tsx) · [偏好](../apps/web/VoiceSettings.tsx)

本机 [NeuTTS 启动入口](../scripts/serve-neutts.py) 预载两款预置音色及英文发音配置，仅在参考录音字节与原文都匹配时复用。自建音色由原服务按请求加载和释放。Web 端播放时最多提前准备下一句。轮到播放时再次比对当前正文，跳过已修订的片段。暂停保持队列，停止释放正在播放和已预取的音频。

## A3 数据与权限

会员数据由实例的 SQLite 维护。注册开关和邀请领取与建号同库校验，新账号同步登记会员。等级策略、个人有效期、待审批申请和操作回执分别持久化。写入通过事务核对当前版本、操作者和操作编号。会员端只接收本人权益与可申请方案的模型名称，管理员端按现有角色复核。每日额度使用北京时间自然日，月预算使用 UTC 自然月。美元金额用整数微美元保存，调用预留、结算和未决记录沿用模型调用账本。[会员契约](../packages/contracts/membership.ts) · [会员接口](../packages/membership/routes.ts) · [计量](../packages/model-gateway/meter.ts)

操作身份来自服务端登录态。按当前实例和主体记录策略版本、修改操作及用量。个人、社群和运营分账。原始 Token 计数独立于网关 Quota。切换开发模式仅改变本地呈现。

Hono 从已验证会话解析账号、实例和角色。所有业务模块接收服务端构造的调用身份。Agent 作为发言者拥有独立参与者 ID，调用工具时另带委托来源、会话、受众与任务。模型提供的参数不能授予身份或权限。

| 数据归属 | 关键对象和约束 |
| --- | --- |
| 身份 | Better Auth 管理用户、凭据和设备会话。账号角色仅 `user`、`admin`。优先从当前服务端记录判定，撤权后使存量会话重新校验 |
| 消息 | 参与者关联人或 Agent。会话、邀请、成员可见区间、消息、回复和回执属于业务库。每个会话的消息顺序稳定，每次编辑和删除产生新的变更序号 |
| 同步 | 维护账号可读取的变更记录和 SQLite 待发事件。账号游标用于恢复，已读位置按成员和会话维护，两者用途独立 |
| 执行 | 业务库保存稳定任务 ID、来源消息、结果消息、操作者、状态和计划。Pi 存储拥有模型轮次、工具检查点、等待信号和提交结果 |
| 记忆与技能 | 按作用域保存来源、版本、可见状态、撤销标记与派生索引。文件输出用业务附件 ID 引用 |
| 行业数据 | 社群模块维护自己的表、查询和统计口径。核心通过已授权查询接口访问，模型只能选择已注册的报表和参数 |

### 授权时点

进入模型前检查身份、成员可见区间和知识范围。调用工具前再检查目标资源与当前权限。等待结束、执行外部操作、生成附件下载地址、追加流式片段和投递最终结果时，都重新核对授权。权限失效时停止相关工作，通知客户端清理受影响的缓存并阻止新内容外发。已被接收方下载的副本无法通过撤权收回。

运营助手使用独立的管理上下文。报表工具在服务端限制查询范围，返回指标定义、时区、时间段、样本数、缺失标识和来源。涉及私人材料的人工服务用独立的分享记录，绑定用户确认的接收者和内容版本。用户改变接收者或内容后重新确认。

## A4 客户端通信

设备注册绑定实例内账号和登录会话，设备 ID 用作路由。领取、续约、工具回填和交接均复核持有设备与有效运行。设备执行只对私聊生效，旧客户端省略目标即可。客户端软件包更新由发行源和系统安装器负责，业务实例没有分发客户端可执行文件的权限。

实例声明 `capabilities.localOnly` 时，客户端自动注册设置 `localOnly=true`，仅当前登录会话可选。旧实例沿用显式注册和原有同账号委派权限，首次连接通过服务器发送。明确选择服务器与尚未选择分别记录，注册期间保留待发送内容。未命名话题以空标题入库，首次发言在标题位置临时显示简短摘录，首轮 Agent 输出携带的标题在消息投递前分离，正式标题和回复在同一事务落库。[设备注册](../packages/devices/registry.ts) · [话题处理](../packages/messaging/runs.ts)

[开发账号、部署和联调记录](connection-and-auth.md)列出具体配置。首期只维护一套业务写入路径与一种实时提示方式。

| 接口 | 契约 |
| --- | --- |
| `GET /api/health`、`GET /api/server-info` | 检查就绪状态与公开配置。明确提示不可达、实例变化和协议版本不兼容 |
| `/api/auth/*`、`GET /api/me` | Better Auth 处理登录与撤销。返回当前身份、角色和可见模块 |
| `GET /api/realtime/token` | 校验登录后签发短期连接 JWT。`sub` 取本实例的用户 ID，响应禁止缓存 |
| `POST /api/speech` | 启用 NeuTTS 后，提交单段 `{text, speaker?}`，最多 320 个 UTF-16 码元。音色为 katy、rick 或本账号的自建音色 ID。每账号同时合成一段，返回禁止缓存的 WAV |
| `GET / POST /api/speech/voices` | 列出本账号的自建音色 ID 和名称。创建用 multipart 提交 id、name、transcript、reference，同 ID 同内容重试返回原记录 |
| `DELETE /api/speech/voices/:id` | 按账号与音色 ID 删除自建音色、录音与原文，返回 204 |
| `POST /api/conversations/:id/messages` | 接收 `clientMessageId`、消息内容、附件引用、回复目标和结构化提及。成功返回服务端消息 ID、顺序号和版本 |
| `GET /api/sync?after=…` | 返回按当前身份过滤的变更页、下一游标和更多页标记。游标失效时先取可见快照，再继续增量 |
| `GET /api/conversations/:id/messages` | 按成员可见区间分页，解析合法的引用与附件。移除成员后只返回必要的清理信息 |
| `GET /api/personal/attention` | 助手标题按本人身份读取待决定、异常、临期和执行中的数量及下次状态变化时间。打开主页时按需读取 `/api/personal`，来源定位沿用原对话的消息权限 |
| 任务、邀请、审批和设备回执 | 以稳定操作 ID 和预期版本提交。重复提交返回原结果，同 ID 载荷冲突返回 `409`。拒绝和过期形成可展示的终态 |

~~~mermaid
sequenceDiagram
    participant C as 客户端
    participant H as Hono
    participant B as 业务库
    participant Q as 后台调度
    participant N as Centrifugo
    participant P as Pi Durable
    C->>H: 发送消息与客户端消息 ID
    H->>B: 校验并原子写入消息、变更、待发事件和唤醒记录
    H-->>C: 已接收与服务端 ID
    Q->>B: 领取已提交的工作
    Q->>N: 向获准接收的账号发布变更提示
    N-->>C: 通知有新版本
    opt 目标助手已被唤醒
        Q->>P: 使用稳定请求 ID 提交任务
        P-->>Q: 回复片段、等待或终态
        Q->>B: 复核权限并更新回复及待发事件
        Q->>N: 合并高频提示后发布
        N-->>C: 通知有新版本
    end
    C->>H: 按游标补拉
    H-->>C: 可见变更与下一游标
~~~

- **发送**。唯一键为会话、发送参与者和 `clientMessageId`。相同请求返回原记录，主动重新生成创建新执行并关联旧回复。业务提交完成即可确认，实时组件故障时保留待发记录，重试时重查收件人。
- **通知**。前台各端用官方 `centrifuge` SDK 连接，服务端自动订阅 `personal:#<userId>`。客户端订阅其他账号和直接发布均关闭。Hono 向当前有权接收的账号发布会话 ID 和最新变更序号。群人数较少时按账号分发，只有人类客户端需要连接。Agent 在 Server 端消费已提交的工作。
- **恢复**。订阅建立后立即补拉，补拉期间继续合并新提示。按消息 ID 和版本去重，在本机写入整页结果后才前移游标。重连、切回前台、发现序号缺口和流式回复长时间无进展时执行对账。短暂丢失最后一条提示时，通过低频前台对账找回。删除和撤权用清理事件同步。
- **退出**。撤销业务会话，停止签发连接令牌，断开对应设备的连接。每次补拉独立验权。过期通知不能换取正文。移动端进入后台后允许连接被回收。

## A5 群消息进入 Agent 的路径

查询本人的群列表、待处理邀请和私有任务只能在本人私聊执行。群内公共助手由社群预算承担，私人助手由主动委托人承担，受托操作沿用委托的预算范围。

[产品规则](PRODUCT.md#p4-人和-agent-的群聊)在服务端执行。客户端可以离线。Centrifugo 的发布、重连补拉、已读回执和客户端渲染都不会创建 Agent 任务。

### 接收与路由

1. **验证输入**。按登录身份解析真人参与者。Agent 输出只能由受信的执行模块提交。校验成员当前有效、回复对象属于本群且可见，将点选的提及解析为参与者 ID。引用块、纯文本昵称、系统事件和历史重放不得伪造提及。
2. **确定目标**。对真人新消息，取结构化提及与直接回复指向的 Agent 的并集，再与已加入且本次可用的 Agent 取交集。普通消息仅写历史。助手间显式委托走任务入口，携带根任务、父任务、目标、剩余轮次与取消状态。对重复路径、预算耗尽或已取消的委托及时终止。
3. **原子接收**。同一业务事务写入消息、变更、待发通知和每个目标的唤醒记录。每条记录绑定来源消息、目标 Agent、触发者、当前成员区间和授权版本。唯一键 `(sourceMessageId, agentId)` 防止重复唤醒。主动重新生成另建请求。客户端重试只取原提交结果。
4. **按范围排队**。对同一群、同一 Agent 的唤醒按消息顺序执行。不同群或不同目标共享有并发上限的执行池。任务开始时重查成员、授权和来源，成员变动期间不沿用过期的授权快照。
5. **构造上下文**。范围键至少包含实例、会话、Agent、用途和当前受众版本。取上一次已处理位置之后、触发消息之前的可见讨论，按消息数和令牌预算裁剪。排除本次请求原文的重复副本。为每条材料附参与者 ID、显示名、时间和消息 ID，标明引文和外部内容。将当前问题放在最后。
6. **提交与恢复**。先持久化运行 ID、上下文范围、输入上界和输出消息 ID，再以稳定 `requestId` 调用 Pi。业务库与 Pi 存储分开提交，中断后先用原请求 ID 找回执行，再修复业务投影。仅在本轮已处理或已明确跳过后推进该 Agent 的进度。进度以当前受众版本内的来源顺序号为准，独立于人的已读位置。失败重试复用原输入上界，其他 Agent 的进度独立维护。
7. **发布**。流式片段合并到同一个回复 ID。发生退群、权限变化或资料撤回时，停止向原范围追加结果，对仍有效的请求重新取材。结束、失败和取消都写入终态并通知有权读取的账号。

### 可见性与成员变动

群消息是否能进入模型，要同时满足发送时记录的分享范围、当前成员资格、Agent 自己的加入区间和输出受众的可见交集。群聊生成面向全群，采用当前受众都能查看的输入。假设助手和小夏分别在第 8、19 条消息入群，其他当前成员更早加入，则新一轮公开回复最早从第 19 条可见消息取材。若小夏离开后在第 40 条重新加入，以本次加入区间重新计算。

成员加入、退出、移除或资料可见性变化时更新受众版本。旧摘要、检索缓存与 Pi 会话按旧版本封存。为新受众建立新的模型上下文，仅从允许读取的原始消息重建。对历史搜索、回复引用、附件和工具也施加相同过滤。对话文本中来自用户主动复述的信息以本次实际发送的内容为准。

## A6 记忆的写入与撤回

实现[个人记忆的产品约定](PRODUCT.md#p5-记忆与隐私)时，原始消息、供当前任务使用的短期状态、可复用的个人记忆分别存放。首期可从 SQLite 的结构化条目和关键词检索开始。

| 数据 | 最小范围 | 可写来源 |
| --- | --- | --- |
| 个人记忆 | 实例、账号、个人助手 | 本人在私聊中明确要求或允许的记忆提取，以及本人在设置中的操作 |
| 群内上下文 | 群、目标 Agent、有效成员区间与受众版本 | 可见群消息和有来源的群摘要 |
| 任务状态 | 委托人、任务 ID、允许使用的资料和输出目标 | 授权后的执行与用户操作 |
| 运营知识 | 社群、资料版本与当前可见范围 | 管理面板维护的资料与受控查询 |

**写入。** 本人明确要求记住、纠正或删除时立即处理。自动提取则在私人轮次完成后由后台批量复盘，从上次处理的消息位置继续。区分一次性条件、用户主动说明和推断。记录来源消息、主题、适用范围、确认状态、版本和修改时间。对同一来源重复处理时去重。敏感候选仅在本人确认后写入。冲突时优先采用用户最新明确选择，其余进入待确认列表。

**召回。** 先在存储查询中限定作用域和有效版本，再按相关性及预算选择条目。每次构造模型请求时检查记忆版本。把记忆作为有来源的事实材料传入，工具权限来自运行时授权。群内或管理用途无法通过工具名、嵌套调用或委派改写私人记忆。

**遗忘。** 修改与删除使用版本条件写入，过期编辑返回冲突。删除时同步使条目失效，更新记忆版本并撤销派生索引、摘要与缓存。按来源留下最小撤回标记，防止旧消息再次被整理为同一记忆。后台复盘可提出修改或删除建议，用户确认后生效。后台重建索引前复核版本。旧模型上下文若包含撤回材料，则重新构造可用历史。原始会话记录的保留与记忆召回分别控制。受影响的定时任务下一次运行时重新解析输入。

## A7 持续任务与恢复

设备执行的恢复单位为一次运行中的模型轮次和工具调用。关闭设备时可以释放租约。允许接管时 Server 继承已确认的结果并拒绝旧执行器回传。仅设备可执行的步骤需要原设备，外部操作继续使用独立确认和回执。设备本地备注与服务端记忆分开，按实例与个人账号保存。

定时执行按委托人检查模型权限和剩余额度。记录稳定的执行标识，恢复时复核费用，投递重试复用既有结果。

[持续任务](PRODUCT.md#p6-技能与持续任务)拆成计划、执行和投递。一个计划可以触发多次执行，一次执行可以产生一个或多个投递目标。计划本身无需占用常驻 Worker。

| 记录 | 必需信息 | 防重复规则 |
| --- | --- | --- |
| 计划 | 所属账号、技能与版本、条件、时区、周期、下次触发、截止时间、暂停状态、来源和目标 | 修改后递增版本。领取前核对版本和状态，旧定时器不能重新激活已暂停的计划 |
| 执行 | 计划或来源消息、预定时刻、输入快照、任务 ID、检查点、截止、重试次数 | 每个 `(planId, scheduledAtUTC)` 只领取一次。手动立即执行使用单独请求 ID。崩溃后接管原执行 |
| 投递 | 执行 ID、结果版本、目标、已尝试次数、下次重试和回执 | `(runId, targetId, resultVersion)` 唯一。消息 ID 稳定，失败只重试投递 |
| 外部操作 | 操作 ID、执行、设备、确认人、对象、最终参数版本、有效期和回执 | 同一操作复用原 ID。先核对设备回执和目标状态，再决定能否重试 |

### 调度和检查点

- 计划按创建者确认的本地时区展示，持久化时保留时区名称与下次 UTC 时刻。夏令时重复的本地时间只触发一次，缺失的本地时间顺延到下一可用时刻。用户修改时区后重新计算下一次。
- 业务库持有下次触发时间。宿主按业务计划和 Pi `onWake` 报告的最早时间设定唤醒，在启动和时钟变化时重算。到期后在事务内创建唯一执行、记录领取版本和有效期、推进计划，再按稳定 ID 提交。回收超时执行时递增领取版本，旧执行者提交结果时必须匹配当前版本。
- 提醒直接生成到期通知。需要判断或工具的工作启动独立任务，按计划的授权取材，只把阶段结果送回目标对话。计划执行前核对技能版本和可用能力，必需技能失效或授权缩小时先暂停并给出原因。条件监测保存上次已观察和已通知的状态，区分“未变化”“检查失败”“等待用户”和“已满足”。相同条件的连续命中合并。手机离线期间，结果仍可从应用读取。
- 暂停计划阻止后续领取。用户显式停止时，向当前执行和子任务传播取消。永久失败或预算耗尽时进入可见失败态，保留可操作的原因。需要确认或设备回执时，使用 Pi 休眠、信号与截止时间保存等待点，重启后恢复。到期后拒绝迟到确认。
- 结果持久化后再投递。业务消息可以按原消息 ID 重试。外部接收方已接收但本地缺回执时标记为「结果待核对」，先查询远端记录或请用户核实。只有确认未送达或目标支持幂等请求时才自动重发。

### 工具和设备

平台按作用域安装工具，默认只装需要的业务工具。通过 `beforeTool` 检查直接调用与嵌套调用，并在实际操作入口再次检查。`modelTools` 控制模型能看见哪些工具，`agent.callable` 列出可被嵌套调用的工具，二者都要覆盖授权测试。模型供应商由 Pi AI 适配，优先支持 OpenAI 兼容接口和 Anthropic，模型名称与 Base URL 由 Server 配置。

技能保存为版本化的说明、输入约束和所需能力清单。内置技能、模块技能、个人技能按所有者和稳定 ID 区分。只在选用时加载对应版本，每次执行都检查当前授权。通过工具适配器接入网页搜索、附件读写、MCP 和设备操作。附件用服务端分配的 ID 定位，网页与文件正文作为外部数据传入。Android 以 Kotlin 日历插件作为首个设备适配器。

Pi Code Mode 按需启动 QuickJS WASM Worker，按用途控制模型工具和允许的业务接口。宿主限制内存、总时长、最大轮次、并发、工具次数和输出。技能只引用注册能力，载入时和运行时分别校验。模型编写的脚本通过受控工具读取文件或网页，通用系统命令和依赖安装留给未来独立执行环境。

有外部影响的调用先保存操作意图。确认记录绑定发起账号、操作对象、最终参数版本和过期时间。恢复时重新检查权限、工具可用性与参数，过期或不匹配则终止或重新申请。仅对可安全重放的操作启用 Pi 的自动重试。设备端持久化操作 ID 与日历事件引用。若设备写入后在保存回执前崩溃，先查询目标，状态不明时要求用户核对。

## A8 可验证性

推理网关在每轮请求时采集上下文构成、阶段用时与服务商计量。上下文估算按序列化后的 UTF-8 字节数除以 3 逐项向上取整，排除思考块。Pi 发起请求时保存当轮的应用指令、工具定义与可见消息，响应结束后保存可展示的回复和工具调用。主对话和话题共用此路径，设备模式在网关采集。请求与响应按轮压缩到 `agent_round_content`，与进度和用量分开。进行中的思考正文从当前流读取，结束时一次保存。[共享数据契约](../packages/contracts/agent.ts)

客户端通过 `GET /api/conversations/:id/insights` 读取最近 24 次调用，向前翻页用回复序号 `before`。开启思考展示后，个人对话用 `thinking=1` 读取文本，前台有正在执行的回复时每 750 毫秒刷新最近 4 次。`GET /api/agent/runs/:runId?content=1` 按需读取逐项正文。省略参数时返回原有统计或结构。两条路径核对执行发起人和当前成员可见区间。群聊、运营会话和定时任务只提供原有明细。

OpenAI 兼容的 Completions 和 Anthropic Messages 使用 Pi 提供的可见思考文本。Responses 只提取明确标记的 `summary_text`。凭据、签名、密文、受保护的设备数据和附件读取结果由服务端过滤。更新前的已完成服务端调用按本人私聊与请求 ID 只读查询 Pi 存档，逐轮核对计量记录中的输入摘要。匹配失败、旧设备日志缺失或原模型没有返回正文时，界面标记相应缺口。[正文投影](../packages/agent/round-content.ts) · [存档读取](../packages/agent/run-archive.ts)

私聊主对话与话题通过 `GET / POST /api/conversations/:id/context` 读取和更新上下文策略。服务端检查所有者及版本，冲突返回 409。接收消息入队时把策略固定在执行记录中，设备领取、进程恢复和服务端接续共用该快照。历史起点和条数在可见范围内筛选，记忆与隐私规则继续作用于实际提示内容。

实测区分模拟、直连与网关，保留环境、样本量及延迟分布。用量与性能报告只使用统计数据。

用实例、会话、消息、任务、执行与操作 ID 关联诊断记录。记录队列等待、模型首字、工具耗时、拒绝原因、补拉数量、投递延迟、重试和用量。监控只保留必要元数据，日志排除密码、令牌、原始对话、私人记忆和工具敏感参数。

接口级回归覆盖空白模块启动、角色撤销、重复请求、消息乱序、跨库提交中断、成员变化、历史回填、计划重入和外部写入失联。测试使用可推进的时钟和可控的模型、设备、通知适配器。再用真实模型和三端联调覆盖同一流程，核对[产品验收](PRODUCT.md#p8-模板与版本范围)及[异常场景](PRODUCT.md#p9-验收时还要试什么)。

## A9 参考实现与取舍

以下是静态核对的固定版本。Value Brand 的授权与数据隔离由本平台实现。

| 设计问题 | 参考实现与本项目采用的做法 | 源码 |
| --- | --- | --- |
| 实时语音 | 参考 LiveKit Agents 的话轮结束等待与插话控制、ElevenLabs UI 的会话和麦克风生命周期。Speech Runtime 提供本机流式识别，当前 Agent 负责回复 | [LiveKit](https://github.com/livekit/agents/blob/08db4e9e727f1ff6246d89a4c50ae1e7a9984543/livekit-agents/livekit/agents/voice/audio_recognition.py#L1734) · [ElevenLabs](https://github.com/elevenlabs/ui/blob/ab51fc716103525ec3746b4ec70cd868aae3a34c/apps/www/registry/elevenlabs-ui/ui/conversation-bar.tsx#L51) · [Speech Runtime](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/bindings/web/tinyasr.mjs) |
| 对话过程 | 参考 Pi Pocket 的展示偏好和步骤折叠，按账号分别保存摘要和工具的展开状态。参考 dsh-claude-style 的过渡效果，允许用户关闭动效 | [展示选项](https://github.com/TannerMidd/pi-pocket/blob/c4cfd0a0ac1e99ab531b00540cbf80e0a9d1dcf9/web/sheets/appearance.js) · [步骤](https://github.com/TannerMidd/pi-pocket/blob/c4cfd0a0ac1e99ab531b00540cbf80e0a9d1dcf9/web/transcript-activity.js) · [动效](https://github.com/Nwflower/dsh-claude-style/blob/adaddcb7a15ea4e74107cd831833365b735d4cfa/packages/client/src/features/chat-fold/fold-motion.css) |
| 上下文 | 参考 dsh-context 的时间线、增量与结构视图和 nanoMuse 的用量入口。A8 在模型请求处直接采集计量和分类，面板按需读取 | [dsh-context](https://github.com/bowenliang123/dsh-context/blob/fef17a07475c6841c81690399b40186981f7c3d7/README.md) · [用量](https://github.com/nano-muse/nanoMuse/blob/81b6227008c29f8626936d4fb58df2207ff70c4e/android/src/android/app/src/main/java/io/github/nanomuse/chat/ContextUsageMeter.kt) |
| 个人跟进 | 参考 nanoMuse 的目标跟进，在客户端按用户时区整理任务、确认项和异常结果，复用原有操作入口 | [GoalFollowUps](https://github.com/nano-muse/nanoMuse/blob/81b6227008c29f8626936d4fb58df2207ff70c4e/android/src/android/app/src/main/java/io/github/nanomuse/goals/GoalFollowUps.kt) |
| 点名与旁听 | OpenClaw 的 Telegram 适配器按群和话题选路，识别对机器人的回复，按上次处理位置截取历史。Hermes 的 Telegram 适配器可把观察与唤醒分开。A5 将这两步放到业务消息事务与后续任务中 | [路由](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/extensions/telegram/src/conversation-route.ts#L65) · [回复判断](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/extensions/telegram/src/bot-message-context.body.ts#L342) · [历史窗口](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/extensions/telegram/src/bot-handlers.message-context.ts#L449) · [静默观察](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/plugins/platforms/telegram/adapter.py#L5866) |
| 防止互相触发 | OpenClaw 的 Discord 适配器按会话及机器人对检测循环。A5 默认只接受人发起的群聊触发，显式委托另计预算 | [机器人对限流](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/extensions/discord/src/monitor/message-handler.preflight.ts#L514) |
| 记忆范围 | OpenClaw 在群、子任务等场景过滤私人启动文件。Hermes 按来源构造会话键。A6 将范围检查扩展到查询、工具、摘要和输出 | [启动上下文](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/src/agents/workspace.ts#L781) · [会话范围](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/gateway/session.py#L752) |
| 记忆整理 | Hermes 将用户事实与环境知识分开，后台修改和删除经待确认流程。A6 将提取建议、用户纠正和撤回记录分开保存 | [提取规则](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/agent/background_review.py#L450) · [后台变更](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/tools/memory_tool.py#L180) |
| 独立执行与结果投递 | OpenClaw 隔离定时执行，Hermes 分开处理错过的周期和投递状态未知的情况。A7 将执行、外部影响和投递分别对账 | [执行会话](https://github.com/openclaw/openclaw/blob/dc615a2f6990288ec4423598fc14088234715598/src/cron/isolated-agent/run-prepare.ts#L202) · [补跑](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/cron/missed_runs.py#L78) · [不确定的投递](https://github.com/NousResearch/hermes-agent/blob/c93c0ea686cd454c04ce6a2be900df7306c566aa/cron/delivery_queue.py#L285) |
| Pi 的恢复能力 | Pi 提供按请求 ID 找回提交、等待信号和重放策略。宿主仍需重新鉴权并核对外部操作结果 | [提交去重](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/durable/README.md#L129) · [工具恢复](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/durable/src/harness/tool.ts#L275) · [审批](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/durable/test/examples/44-approval-gate.ts#L45) |
