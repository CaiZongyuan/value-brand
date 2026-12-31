# Value Brand 技术架构

**目标版本为 M4–M5。** [PRODUCT.md](PRODUCT.md)定义产品行为与验收，本文件规定实现这些行为所需的模块接口、数据归属和恢复语义。接口名称是各工作树对齐用的设计目标。已完成的实验见[跨端验证](client-feasibility.md)和[认证与通信验证](connection-and-auth.md)。

## A1 运行拓扑

**下一阶段目标。** Rust/Axum 模块化单体逐项接手实例的身份认证、业务授权、共享数据、计量、调度和投递。实例内置 SSE，默认使用 SQLite 和本地文件。执行设备按需启动 Pi 工具循环，向实例申请模型轮次。实例侧的 Pi 适配器负责模型协议，工具调用交给客户端。所有 Pi Worker 退出后，实例仍能独立处理登录、人与人之间的消息、同步、账号管理和普通应用操作。服务就绪和助手执行能力分别报告。[控制面决策](adr/0019-axum-control-plane.md) · [独立部署](adr/0021-independent-instance.md) · [客户端工具](adr/0023-client-tools.md)

**现有部署。**

M3 在同账号的终端中增加 Pi 执行器。Web 与 Capacitor 采用 Worker 和 IndexedDB，Electron 采用 Utility Process 与 SQLite。支持本机运行的客户端默认将私人对话交给当前设备。通过 [设备协议](../packages/contracts/device.ts) 与现有 Hono 实例逐轮交互，Server 负责授权、调用模型、计量和投递，设备驱动工具循环。设备凭证留在宿主，独立执行进程只收到当次工作和获准的调用结果。下图为服务端执行路径。

模型服务支持开发模拟、直连与可选 New API 网关。网关独立运行，管理令牌和调用密钥仅存在于服务端。[网关约定](adr/0012-model-access.md)

通道配置通过 Hono 的管理员接口调用服务端固定的 New API 源。独立控制台使用单独的 HTTPS 域名。控制台链接和内部网关地址分别配置。同步器将当前可用聊天模型映射为实例模型目录，持久化上次成功快照与同步偏好，原子更新选择与授权查询，按账号发送设置变更提示。仅在配置渠道权限时开放渠道管理操作。渠道写入与用户、额度管理使用独立的限权令牌。

应用镜像以 `value-brand-control --instance` 启动。Rust 进程负责公网 HTTP 入口、登录、邀请、注册、同步、消息回执、SSE、本地附件与协作空间。在启动时先让 Node 工作进程完成数据库初始化，取得随机回环端口后才监听公网端口。完整聊天、社群、模型、计划、对象存储和 Web 静态资源仍由该进程服务。旧版客户端的 Centrifugo 连接按部署配置启用。[入口](../crates/control-plane/src/server.rs) · [生命周期](../crates/control-plane/src/worker.rs)

~~~mermaid
flowchart TB
    Web[Web] --> Client[React 应用与共享客户端]
    Desktop[Electron] --> Client
    Mobile[Capacitor Android 与 iOS] --> Client
    Mobile --- Device[Kotlin 与 Swift 设备工具]
    Client -->|HTTPS 命令与同步| Core
    Client --> Tools[本机工具与隔离沙箱]
    Tools --> External[网页、查价和只读 MCP]
    Core -->|SSE 变更序号| Client
    Legacy -->|旧版 WSS| Client
    subgraph Instance[独立 Server]
        Core[Rust 与 Axum] --> DB[(SQLite 业务数据)]
        Core -->|本机回环| Hono[Hono 业务模块]
        Hono --> DB
        DB --> Dispatch[待发事件与调度]
        Dispatch --> Legacy[可选 Centrifugo]
        Dispatch --> Runner[Pi Durable]
        Runner --> State[(SQLite 执行状态)]
        Runner -->|业务授权与结果| Hono
    end
    Runner -->|Pi AI| Model[外部模型]
~~~

- **部署**。pnpm workspace 管理 TypeScript 工程。应用镜像包含 Node.js 24 和 Rust 可执行文件。持久卷保存实例标识、数据库和附件。新装默认使用内置 SSE。旧版兼容模式把 `/connection/websocket` 指向 Centrifugo，发布接口只给 Server 使用。[启动与回切](self-hosting.md#协作写入与回切)
- **配置**。每一套实例独立持有 Better Auth、实时连接签名、发布及模型凭据。公开配置只有实例标识、展示名、协议版本、登录方式和品牌。客户端使用固定或手填地址连接，Web 默认同源。切换实例时停止旧订阅并撤下旧视图。
- **恢复**。应用启动先执行数据库迁移，再恢复待发事件、未结束的执行和到期计划，最后开放就绪检查。停机前停止领取新任务并关闭 Harness。备份时协调业务库、执行库和附件的同一恢复点。重启后的跨库一致性依赖稳定请求 ID 与对账。

## A2 模块分工

产品构建配置固定客户端安装身份、品牌和受信更新仓库。Fioly 沿用 Vivian 的桌面数据目录、安装 ID、发布附件前缀和原生桥接标识，展示名、字标与默认助手名由产品配置提供。服务实例仅声明协议、软件版本和已开放能力。个人模式独立于实例会话，凭据留在该设备，用户显式选择后才直连模型。设备缓存按实例和账号分区，受保护内容先在线复核权限再复用。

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
| `crates/control-plane` | `--instance` 为完整实例入口，`--serve` 在已初始化的数据库上独立运行核心服务。保留只读对照及 `--space-writer` 私有管道模式 |
| `packages/messaging` | 接收消息、确认成员资格、记录变更、解析唤醒目标、取得可见历史和投递结果 |
| `packages/agent` | 组织获准上下文、模型准入和运行记录。迁移时将现有服务端工具分派移交给执行设备 |
| `packages/device-runtime`、`packages/device-client` | 在客户端驱动 Pi 循环，按设备权限调用工具、请求本人确认并提交回执 |
| `packages/memory`、`packages/skills` | 记忆召回、纠正、撤回、技能版本与授权。所有读写都携带应用提供的作用域 |
| `modules/community` | 管理顾问、用户分组、权益、活动、报名、服务请求和只读指标。公开页面、工具、知识和迁移注册项 |

业务模块清单提供稳定 ID、版本、迁移、页面入口、管理视图、工具及指标。以模块 ID 为名称前缀。启动时检查重复注册和缺失依赖。停用模块时撤下入口和工具，关联计划显示暂停原因，保留其数据。空白配置应通过独立构建、全新建库、登录和聊天测试。[模块选择的原因](adr/0009-domain-modules.md)

### 应用与插件（设计目标）

**跨端契约。** 应用与插件共用 Value Brand 定义的版本、能力和操作契约。Web 与 Electron 使用 React，手机在现有原生页面接入 OpenUI 的共同组件。应用版本、数据空间的记录版本和临时界面状态分别管理。复杂交互内容通过隔离宿主申请已登记的操作，宿主与托管业务分别检查授权。[渲染决策](adr/0020-app-contract-and-renderers.md)

**首批清单实现。** 助手返回普通 Markdown 任务列表，原始建议按所在对话的规则保存。客户端提取标题和条目，用内置组件呈现。勾选、草稿、增删和保存操作只写本机 IndexedDB，首次使用时缺少 IndexedDB 则使用本机存储回退。应用按实例、账号和来源区分，个人模式单独分区。已保存清单可独立于原消息打开。[提取](../packages/light-apps/seed.ts) · [存储](../packages/light-apps/store.ts) · [清单界面](../packages/light-apps/view.tsx)

支持清单分享的实例声明 `capabilities.listShares`。认证后的 `/api/light-apps/shares` 支持创建、列举本人的有效链接、按随机标识读取和由创建者撤销。SQLite 按账号与请求编号去重，限制每个账号 100 份有效分享、2 MiB，实例合计 128 MiB。按访问回收过期数据，撤回与过期后仅保留计入额度的去重键。容量计数随同一事务更新。[服务端](../packages/light-apps/shares.ts) · [分享流程](../tests/light-app-shares.jsonl)

[应用与插件](PRODUCT.md#应用与插件)共用扩展包管理机制。默认由创建端保存程序、输入、附件、开发对话和版本。客户端按本机身份、实例与账号分区，个人模式使用独立的本机身份。应用标识独立于模型、密钥和聊天草稿。安装版使用应用私有持久目录与本地数据库，Web 使用当前浏览器的 IndexedDB 并提示导出。离线冷启动在本机验证当前身份后即可打开本机应用。退出账号锁定对应分区。清理可重建缓存时保留本机原件。[本机与托管边界](adr/0016-local-first-apps.md)

**应用标识。** 交互内容关联来源消息和内容版本。用户保存时建立应用及来源关联，重复提交同一次保存返回原结果。升级沿用应用标识，开发对话、版本历史、使用记录和数据空间按此标识关联。按模板新建或另存修改版时分配新标识，保留来源版本。[决策记录](adr/0015-app-identity.md)

**对话内交付。** 宿主根据请求和可用能力选用原生组件、受限 HTML 或已构建的隔离页面。主对话、独立话题和个人模式共用试用与发布流程，按各自身份分区存储。对话里仅保存可同步的消息与引用，按 A8 分流生成材料。本机按来源和内容版本关联试用记录，展开时复用同一份输入和草稿。首次保存原子登记应用标识、来源和试用数据，重试复用同一回执。旧清单按原存储键建立映射，保留同名应用各自的归属。

**更新与恢复。** 日常操作只推进数据版本。新增功能时用开发副本生成候选版本，按项目版本关联源码、依赖锁和测试结果。自动检查使用模拟数据，与用户真实试用输入分开。用户确认后复核当前发布版和最新数据，验证迁移再切换。检查失败或旧结果迟到时保留现有版本与数据。旧版单页 HTML 可以沿原路径读取和恢复。[项目契约](../packages/light-apps/projects/contract.ts) · [版本存储](../packages/light-apps/widgets/store.ts)

**数据空间。** 应用版本定义数据结构、关系和可用操作。SDK 默认在本机读写。为协作创建空间时复制选中记录，协作者随后使用同一个托管空间。开启个人同步时为选中范围建立实例副本，服务器确认首份快照后才启用增量同步。各端本地保存个人草稿，启用草稿同步时按本人隔离。开发副本和正式版本使用各自的数据，发布前验证迁移和恢复。

**Web 轻应用。** 轻应用优先使用包含 CSS 和 JavaScript 的单页 HTML，直接在本机预览。React 与 TSX 经构建后交付浏览器资源包。客户端按版本保存资源，应用状态独立持久化。个人模式在本机保存源码、资源和状态，使用独立于实例的存储范围。实例内容按 A3 复核权限，缓存命中也要检查可用范围。

**应用组件。** 复用客户端设计变量、语言和 UI SDK 的操作语义，提供基础控件、表格与图表、日历与时间轴、内容与附件、协作、助手、确认卡、设备选择和响应式布局。标准组件和自定义 React 组件都提供可检查的名称、状态和操作。应用主题与自定义 CSS 限定在应用内。

**依赖。** 运行环境提供 React、应用 SDK 和标准组件。平台缓存验证过的依赖，按需加载或打包。自定义 npm 包与 GitHub 项目在隔离环境中安装和构建。每个版本保存依赖来源、解析后的版本或提交以及锁定信息，供复测与恢复。

**应用对话。** 主对话、个人模式和本机应用话题共用消息流、气泡、输入与发送组件。客户端识别创建、使用、提问和改版意图，创建时根据计时、绘图、组件和插件等需求选择运行环境。本机用来源消息标识和版本绑定应用，后续操作沿用同一个应用标识。实例会话只向消息接口提交文字和本机应用标记。请求回执恢复时由本人确认继续生成，打开已完成的预览仅执行本机检查。自动检查与真实试用分开。首次发布将同版草稿的试用数据和版本原子写入，后续版本沿用正式数据。[意图](../packages/light-apps/guidance.ts) · [能力选择](../packages/light-apps/projects/protocol.ts) · [交付](../packages/light-apps/widgets/inline.tsx) · [本机话题](../packages/light-apps/projects/session.ts)

**运行隔离。** 第二批采用受限 HTML 和隔离的 JavaScript 运行时。客户端按需加载 Worker，使用 parse5 提取页面和单个内联脚本。每次交互在新的 QuickJS WASM 上下文里执行同步 update(state,event) 和可选的 render(state)。宿主按允许的标签、字段、样式和控件将结果渲染为 React 与 UI SDK 组件。旧版文本绑定里的排版标签只提取可读文字与换行。脚本只接触 JSON 状态和事件。原生桥、网络与登录态留在宿主。[协议](../packages/light-apps/widgets/protocol.ts) · [执行器](../packages/light-apps/widgets/engine.worker.ts) · [界面](../packages/light-apps/widgets/Surface.tsx)

单份源码 128 KiB、状态 64 KiB、脚本堆 8 MiB、栈 256 KiB。脚本限时 200 ms，Worker 任务含载入和解析限时 5 秒，空闲 30 秒释放。测试用独立状态执行启动、最多六个输入控件、最多四种本机操作和再次启动。发布前另用当前数据检查兼容性。[检查流程](../packages/light-apps/widgets/development.ts) · [版本存储](../packages/light-apps/widgets/store.ts)

开发话题按本机身份和应用标识写入 localStorage，发布时沿用草稿标识。界面切换期间保留正在执行的请求，离开该账号时中止。新客户端通过 NDJSON 获取字符计数和最终结果，兼容原 JSON 返回。编辑优先请求精确文本替换，逐条核对唯一匹配，完整结果通过启动与交互检查后才替换预览。宿主绘制卡片、指标和最多八张图表，每张限 32 个数据点。[话题](../packages/light-apps/widgets/topics.ts) · [增量编辑](../packages/light-apps/widgets/patch.ts) · [图表](../packages/light-apps/widgets/WidgetChart.tsx)

**现有服务接口。** `inlineApps` 与 `widgetModel` 同时可用时，客户端可在本人的主对话和话题中发送 `POST /api/conversations/:id/messages?localApp=1`。消息和回执记录 `localApp` 标志并按原消息编号去重，单独的模型调用负责生成。操作、源码、授权和本机数据由客户端保存。`lightSpaces`、`lightWatches`、`deviceTools`、`communityAppointments` 分别控制协作、查价、设备工具和预约入口。网页和只读 MCP 通过设备宿主执行，旧代办接口返回 410。[消息](../packages/messaging/index.ts) · [模型](../packages/agent/widget-model.ts) · [外部请求](../packages/device-client/external.ts) · [查价授权](../packages/light-apps/watches/devices.ts)

**协作写入。** 实例启动时选择唯一写入方，覆盖创建、编辑、邀请、接受、拒绝、撤邀、移除成员和删除空间。默认镜像由 Axum 验证输入并执行事务。源码调试可用 Hono 直接写入，或通过私有管道向 Rust 传递已核验的身份和命令。两条 Rust 入口共用 SQLite `BEGIN IMMEDIATE` 事务，复核实例、会话、操作权限、版本与容量，将状态、回执、账号变更及触发器生成的待发记录一并提交。原编号和原载荷用于核对提交结果未知的请求。[协议](../packages/contracts/spaces.ts) · [HTTP](../crates/control-plane/src/spaces/http.rs) · [事务](../crates/control-plane/src/spaces.rs)

共享清单详情中的 `itemGrant` 标识本次成员资格，所有者使用空间编号，受邀成员使用本次邀请编号。移除成员会提升空间版本并清理该成员的编辑回执。重新加入产生新的邀请编号。每个空间保留最近 64 个编辑版本的回执，命中后返回当前可见详情。过期回执由版本检查阻止重放。旧实例的详情缺少该字段时，客户端沿用整份 `PUT`。[清单接口](../packages/light-apps/spaces.ts) · [客户端合并](../packages/light-apps/space-edit.ts)

**工具迁移目标。** 设备宿主检查权限并执行应用操作。网页、查价和 HTTP MCP 由宿主直接连接获准的外部服务。客户端按本机能力开放受限脚本和系统工具，新增原生能力随宿主发布。外部账号凭据由执行设备保管。模型渠道密钥留在实例。协作写入、预约等共享操作经业务接口提交，由服务端复核身份、范围、版本和当前授权。[应用与授权](adr/0013-apps-and-plugins.md) · [迁移计划](agent-platform-plan.md#客户端工具迁移)

跨应用查询和操作按调用应用、目标数据空间、获准字段与操作校验。专业助手的工具与应用内记忆受同一范围约束。应用自动化将时间、事件、条件或 Webhook 触发交给 A7 的执行和投递流程。沿用 A3 的计量主体，另按应用记录模型用量、预算、调用频率和存储占用。

**迁移。** 导出时按本人权限提取源码、应用定义、依赖清单、业务数据、附件、技能和自动化规则。目标实例按本地账号重新建立资源引用、解析依赖和校验授权。凭据、原设备权限和运行中的任务回执留在原实例。[扩展包与个人数据](adr/0014-extension-packages.md)

#### 网页与多文件工程

工程清单和源文件、开发话题、发布版本保存在创建端。单项目最多 48 个文件、每个 128 KiB，项目总计 256 KiB。工程记录与运行数据分开写入 IndexedDB。备份包含源码和本机业务数据，不含插件授权和服务器函数数据。宿主提供异步的状态、记录表与工程私有文本文件接口。[契约](../packages/light-apps/projects/contract.ts) · [持久化](../packages/light-apps/projects/store.ts) · [数据接口](../packages/light-apps/projects/data.ts)

Web 和 React 工程通过独立 Worker 按需加载 esbuild WASM。构建器只解析工程虚拟目录、内置 React 和已批准的浏览器依赖。第三方包来自 npm 官方仓库，用户显式指定主包和子依赖的准确版本，每次加载时核对归档完整性。构建结束释放 Worker。客户端按脚本清单在无生产数据的预览中操作页面，开发模型可收到合成页面的诊断。[编译器](../packages/light-apps/projects/compiler.worker.ts) · [依赖](../packages/light-apps/projects/npm.ts) · [运行检查](../packages/light-apps/projects/runner.ts)

网页的脚本只在不透明来源的沙箱中运行。Web 和 Electron 用受限 iframe 承载中继页，手机将中继页放在无 Capacitor 桥的独立 WebView。中继页与子帧用专用端口传递有限操作。宿主校验调用方和参数，再请求使用者逐次确认外部能力。浏览器内执行的同步 JS 受所在渲染进程的调度限制。[沙箱页](../apps/web/public/fioly-sandbox.html) · [宿主通道](../packages/light-apps/projects/frameTransport.ts) · [授权调度](../packages/light-apps/projects/operations.ts)

支持工程生成的实例声明 `appProjects`。插件和自定义函数的同步 JavaScript 入口 `handle(input, db)` 在执行设备的受限 QuickJS Worker 里运行。旧函数数据经本人确认后移交本机，实例继续核对历史回执。`projectSync` 提供本人按范围启停同步和清除副本的接口。`widgetSync` 在同一接口中按 `widget:` 前缀分派普通轻应用，独立校验版本、数据与修改需求。三个范围分别维护授权代次、版本和操作编号，更新前复核账号会话、预期版本、摘要与共享存储额度。试用记录、来源关联与插件授权保留在本机。[旧函数](../packages/light-apps/projects/function-routes.ts) · [执行限制](../packages/light-apps/projects/function-engine.ts) · [个人同步](../packages/light-apps/projects/sync-routes.ts) · [轻应用副本](../packages/light-apps/widgets/sync.ts)

#### 服务器资源预算

实例沿用 Hono、SQLite 和现有通知通道。模板和结果快照提供静态资源。协作和公开提交走内置事务，托管程序的界面仍在访问端运行。所有应用共用表、连接和调度器。单个应用没有常驻进程、容器、数据库连接、轮询器或专用 WebSocket。索引只取最近的到期时间，使用一个可重排的唤醒点，按批领取到期任务。访问时分页读取，用完释放。

以下为轻量部署的初始工程预算，按 [P9](PRODUCT.md#p9-验收时还要试什么) 在实际部署环境复测。基线采用同一实例、相同用户与连接数。[测量方法和结果](mobile-app-research.md#轻量托管实验)

| 场景 | 目标或限制 |
| --- | --- |
| 本机应用日常使用 | 服务器新增应用记录、定时唤醒和模型调用均为零 |
| 1,000 份空闲共享清单 | 每份 20 项、3 位成员、1 条未来计划和 1 份微型模板。预热后连续 5 分钟，服务端平均 RSS 增量 ≤ 8 MiB，平均 CPU 增量 ≤ 单核 0.5%，数据库和资源文件增量 ≤ 8 MiB |
| 连续 1,000 次清单勾选 | 单次事务平均进程 CPU ≤ 1 ms，事务耗时 P95 ≤ 5 ms。采样数据库、WAL、共享内存文件和资源文件，合计增量峰值 ≤ 16 MiB |
| 轻应用存储 | 默认单个发布包压缩后 ≤ 256 KiB、展开后 ≤ 1 MiB。每个应用保留的各版程序包和结构化数据合计 ≤ 2 MiB，实例中所有轻应用合计 ≤ 128 MiB。托管附件单独授权、计入现有文件配额。上限可由部署者调整 |

按内容摘要在同一授权域内复用不变资源，公共依赖随宿主提供。事务中预留额度并检查解包上限，超额拒绝新增写入并保留当前可用版本。索引、回执、同步日志、临时文件和备份分别监测物理占用。合并变更提示，旧游标用快照恢复。去重记录按有效期压缩，迟到请求先校验版本，结果不明的外部操作保留待核对凭据。清理过期分享和无引用产物，保留被有效版本引用的内容。

实例处理内置业务事务、排期和通知。自定义脚本、npm 构建及 Chromium 测试交给具备相应能力的授权客户端，按需启动并限制并发。设备不可用时保留本机版本并提示所需能力。远程模型、构建和外部请求分别计量、限频和设置超时，完成交付后释放临时目录，失败或无人领取的构建产物最迟 24 小时清理。

### 客户端适配

**双端原生预览。** Android 使用 Compose，iOS 使用 SwiftUI 与 UIKit。宿主按能力启用原生主对话、话题、真人私聊、群聊、花园、清单、听写与通话。花园只收到当页可见的问候、场景键和控件状态。构建时生成包内图片索引，原生按实际显示尺寸读取。消息目录、应用、服务和设置使用原生底栏，页面按实测高度预留空间。当宿主拒绝挂载、出现模态界面或键盘时，原生底栏让出位置。每次页面挂载使用独立页面编号和操作序号，切换登录后旧操作失效。同步与草稿写入分别按登录代次和版本核对。设备执行继续遵循 A7，轻应用沿用独立脚本环境。[对话与花园](../packages/contracts/native-chat.ts) · [导航](../packages/contracts/native-navigation.ts) · [双端实施计划](native-mobile-plan.md) · [架构决策](adr/0018-native-mobile.md)

三端的视觉契约由 [tokens.css](../packages/ui/tokens.css) 定义。组件从 [controls.tsx](../packages/ui/controls.tsx) 和 [Kubai Line 图标](../packages/ui/icons.tsx) 取用，业务模块只定义场景布局与组合。以 4px 为间距单位，嵌套圆角取外层半径减内缩距离，下限 4px。连续圆角按渲染引擎能力启用，胶囊和圆形保持圆弧。界面文案通过 [语言入口](../packages/ui/i18n.ts) 在渲染时选择，时间和数字复用同一地区设置。

- React 19 + Vite 产物由 Web、Electron 和 Capacitor 加载。UI SDK 提供行为，项目组件层集中定义样式与变体。复用登录、列表、输入框、Markdown、工具卡和任务页。在 UI 测试中用 `createAgent` 检查控件标签、动作与确认。应用的模型工具由 Server 另行授权。
- 客户端按设备保存界面预设 `vb-preset`（`garden` 或 `classic`），与明暗设置 `vb-theme` 独立。[预设样式](../apps/web/presets.css) 在根元素覆盖共享视觉变量，弹窗与页面共享当前光色。光线选择只保留到退出当前工作区。图标跟随界面外观，花园换景独立生效。桌面端只接收主窗口传来的明暗状态，从安装包中选择对应图标。iOS 使用 AppIcon 资源目录，Android 通过日夜资源提供自适应图标和单色模板。
- 花园首页与主对话共用会话 ID、输入组件和草稿。四个时段共享透明 WebP 花枝，CSS 控制景深与摆动。首页与聊天顶栏的绒糖使用 Bloub 预渲染表情，其他形象和形象设置复用原播放器。静置、后台、遮挡和减少动效统一控制动画与换景计时器。Android 的 `updateAppearance` 可用 `bottom` 指定底部系统栏背景，省略时沿用单色背景。
- Electron 渲染进程开启上下文隔离和沙箱。预加载层只公开声明过的原生操作。Android 使用 Capacitor 插件接入 Kotlin。受信任的主界面随客户端发布，只接收实例提供的数据和受支持的配置。自定义 Web 应用由隔离环境加载。
- 客户端将会话材料交给 Web 安全 Cookie 或原生安全存储适配器。草稿和缓存以实例、账号、会话区分。账号切换使旧请求失效，迟到的异步结果只能被匹配的登录会话接收。
- Android 在键盘可见时由一个适配器处理窗口缩放与安全区，测试中文输入法、返回手势、附图、长列表滚动和弱网恢复。设备推送携带最少唤醒信息，恢复后通过业务接口取消息。

### 本机语音

Fioly Android ARM64 通过 Capacitor 的 VivianSpeech 直接调用 NeuTTS Mini 1，端侧分支在读取实例语音能力前选定。打开音色或通话、发送待朗读消息时准备 Q8 模型和当前音色，按语言复用。音色编码器在新增音色时解包。JNI 按 24 kHz PCM16 分块返回。原生预览使用 AudioTrack 有界队列，正常预缓冲 240 ms。预取下一句后由共享朗读器复核可见文本，再允许播放。界面接收播放进度与音量，普通构建继续用 Web Audio。取消信号到达合成回调，应用退到后台时释放模型。自建音色在本机编码，按实例地址、实例 ID 和账号隔离保存编码文件与原文。手机语音引擎关闭遥测。[原生播放](../apps/mobile/android/app/src/main/java/com/valuebrand/app/SpeechPlayback.kt) · [原生插件](../apps/mobile/android/app/src/main/java/com/valuebrand/app/SpeechPlugin.kt) · [端侧合成](../apps/mobile/android/app/src/main/cpp/speech.cpp) · [语音路由](../apps/web/speechService.ts)

Web、Electron 和 Capacitor 共用语音会话。构建时可指定 Speech Runtime，Vite 仅发布 Web SDK、WASM 和已准备的 TinyASR 语言资源。客户端按语言从同源载入，SDK 验证模型与识别 Worker。AudioWorklet 采集单声道音频并转换为 16 kHz，按 100 ms 分块顺序交给 Worker，积压超过三秒时结束采集。未打包对应语言时仅接受浏览器确认已安装、支持 `processLocally` 的识别器。[资源装配](../apps/web/speechAssets.ts) · [采集](../apps/web/tinyAsr.ts)

实时对话复用 A4 的消息提交、去重、执行位置与补拉。常规稳定文字后等待 550 ms。TinyASR 检测到明确语音、持续安静 600 ms 且识别未积压时请求最终转写。已有停顿的稳定结果再等待 80 ms，临时结果会推迟提交。通话中的增量正文可在逗号等停顿处开始播报。按回执消息 ID 与助手的 `replyTo` 关联本轮。临时插话暂停当前音频，撤回后恢复，确认新句后停止上一轮。静音只释放采集，退出时同时取消播报和待发送计时器。[话轮控制](../apps/web/VoiceChat.tsx) · [调研记录](voice-research.md)

实例设置 `VALUE_BRAND_NEUTTS=1` 且成功加载私有目录的 Katy、Rick 样本和原文后声明 `capabilities.neuTts`。私人助手分句提交可见正文和音色 ID。Hono 从预置目录或当前账号的 `speech_voices` 取得参考音频与原文，按原文判定参考语言，通过 multipart 请求交给宿主回环地址的常驻 NeuTTS Mini 1 服务。自建样本在客户端转成 24 kHz 单声道 PCM16 WAV，服务端复核格式、时长和归属。客户端取消时中止请求、停止播放并回收音频 URL。[合成接口](../apps/server/speech.ts) · [新增音色](../apps/web/VoiceSample.tsx) · [播放队列](../apps/web/localSpeech.ts)

桌面和普通 Web 使用窗口内的 Alt + S 和指针手势，长按阈值为 320 ms。Android 和 iOS 原生预览使用平台手势，窄屏触控 Web 使用指针捕获，按住 280 ms 开始听写，松手时按位移选择发送、取消或编辑。仅空草稿可在识别完成后自动走原有发送路径。输入框的声波按 100 ms PCM 块的均方根能量平滑变化，浏览器内置识别器使用语音起止事件。通话页以播放器的发声事件驱动宠物，字幕开关独立于合成。自动朗读只匹配本窗口发送回执及对应回复，页面隐藏和切换会话时注销待播目标。[原生语音投影](../apps/web/NativeVoice.tsx) · [手机输入](../apps/web/PhoneInput.tsx) · [听写](../apps/web/VoiceInput.tsx) · [通话](../apps/web/VoiceCall.tsx) · [偏好](../apps/web/VoiceSettings.tsx)

本机 [NeuTTS 启动入口](../scripts/serve-neutts.py) 预载两款预置音色及英文发音配置，仅在参考录音字节与原文都匹配时复用。自建音色由原服务按请求加载和释放。Web 端播放时最多提前准备下一句。轮到播放时再次比对当前正文，跳过已修订的片段。暂停保持队列，停止释放正在播放和已预取的音频。

## A3 数据与权限

会员数据由实例的 SQLite 维护。注册开关和邀请领取与建号同库校验，新账号同步登记会员。等级策略、个人有效期、待审批申请和操作回执分别持久化。写入通过事务核对当前版本、操作者和操作编号。会员端只接收本人权益与可申请方案的模型名称，管理员端按现有角色复核。每日额度使用北京时间自然日，月预算使用 UTC 自然月。美元金额用整数微美元保存，调用预留、结算和未决记录沿用模型调用账本。[会员契约](../packages/contracts/membership.ts) · [会员接口](../packages/membership/routes.ts) · [计量](../packages/model-gateway/meter.ts)

操作身份来自服务端登录态。按当前实例和主体记录策略版本、修改操作及用量。个人、社群和运营分账。原始 Token 计数独立于网关 Quota。切换开发模式仅改变本地呈现。

**身份移交。** Axum 对既有账号使用兼容的 scrypt 密码格式和签名 Cookie，按 Bearer 优先的规则查验会话。注册和邀请领取沿用原表，保留同一登录、撤销和会员登记记录。私有工作进程从原始凭据复核本人身份。原始令牌仅随必要的受信回环请求传递。进程中断后保持核心路由可用，真人消息交给 Rust。启动替代进程后切回完整聊天入口。切换只影响新请求，已发出的请求沿原路径核对回执。[会话](../crates/control-plane/src/auth.rs) · [注册](../crates/control-plane/src/registration.rs) · [转发边界](../crates/control-plane/src/compat.rs)

业务模块接收服务端从已验证会话解析的账号、实例和角色。Agent 作为发言者拥有独立参与者 ID，调用工具时另带委托来源、会话、受众与任务。模型提供的参数不能授予身份或权限。

**模型渠道。** 目标部署默认多渠道直连，New API 为唯一可选网关。每个直连渠道独立管理凭据引用，公开模型标识对应渠道和上游模型。实例按实际调用记录付款主体、模型、渠道和计价快照。旧的单密钥配置映射为一个直连渠道。New API 的影子账号、余额和未决操作沿用原网关核对路径。[渠道与结算](adr/0022-model-channels-and-settlement.md)

| 数据归属 | 关键对象和约束 |
| --- | --- |
| 身份 | 当前认证组件管理用户、凭据和设备会话。账号角色仅 `user`、`admin`。优先从当前服务端记录判定，撤权后使存量会话重新校验 |
| 消息 | 参与者关联人或 Agent。会话、邀请、成员可见区间、消息、回复和回执属于业务库。每个会话的消息顺序稳定，每次编辑和删除产生新的变更序号 |
| 同步 | 维护账号可读取的变更记录和 SQLite 待发事件。账号游标用于恢复，已读位置按成员和会话维护，两者用途独立 |
| 执行 | 业务库保存稳定任务 ID、来源消息、结果消息、操作者、状态和计划。Pi 存储拥有模型轮次、工具检查点、等待信号和提交结果 |
| 记忆与技能 | 按作用域保存来源、版本、可见状态、撤销标记与派生索引。文件输出用业务附件 ID 引用 |
| 行业数据 | 社群模块维护自己的表、查询和统计口径。核心通过已授权查询接口访问，模型只能选择已注册的报表和参数 |

### 授权时点

进入模型前检查身份、成员可见区间和知识范围。调用工具前再检查目标资源与当前权限。等待结束、执行外部操作、生成附件下载地址、追加流式片段和投递最终结果时，都重新核对授权。权限失效时停止相关工作，通知客户端清理受影响的缓存并阻止新内容外发。已被接收方下载的副本无法通过撤权收回。

运营助手使用独立的管理上下文。客户端的报表工具调用实例授权的查询接口，实例限定查询范围，返回指标定义、时区、时间段、样本数、缺失标识和来源。涉及私人材料的人工服务用独立的分享记录，绑定用户确认的接收者和内容版本。用户改变接收者或内容后重新确认。

## A4 客户端通信

**应用同步。** 本机应用只在原设备解析来源关联。用户选择同步或发布后，按应用、范围、目标实例和操作编号提交版本清单，再传缺少的资源和授权数据。服务端确认内容完整并复核权限后原子启用，失败可按原编号续传。修改按记录版本和操作编号提交，复用账号变更游标。撤销时先拒绝旧链接、租约和待发写入，再停用订阅、清理失权缓存并按引用回收资源。停止个人同步时先核对最新版本及本机持久化结果。

**个人设备。** 注册绑定实例内账号和登录会话，设备 ID 用作路由。退出该登录即撤销对应设备登记。现有私聊协议允许旧客户端省略目标。迁移后由新能力声明区分能处理的工具，省略目标或旧版指定服务器时，缺少授权执行设备的工具步骤进入等待。

**社群执行设备。** 管理员在实例内配对，设备使用独立且可撤销的凭据主动连接。登记绑定社群、获准助手、工具、资料范围、外部连接和授权版本。凭据只用于指定范围的领取、续约和回填。个人与社群的工作目录、连接凭据、任务队列和回执分区管理。设备上报的能力与实例授权取交集。暂停或撤销时使旧领取版本失效，再次启用时重新核验。[授权决策](adr/0024-community-execution.md)

客户端软件包更新由发行源和系统安装器负责。业务实例分发的扩展包仅在 A2 约定的环境中运行，无权替换客户端可执行文件、主界面或原生桥接代码。

实例声明 `capabilities.localOnly` 时，客户端自动注册设置 `localOnly=true`，仅当前登录会话可选。旧实例沿用显式注册和原有同账号委派权限，首次连接通过服务器发送。明确选择服务器与尚未选择分别记录，注册期间保留待发送内容。未命名话题以空标题入库，首次发言在标题位置临时显示简短摘录，首轮 Agent 输出携带的标题在消息投递前分离，正式标题和回复在同一事务落库。[设备注册](../packages/devices/registry.ts) · [话题处理](../packages/messaging/runs.ts)

实例声明 `capabilities.realtimeSse` 时，客户端从同一个 API 入口接收 SSE，沿用账号游标补拉。连接旧实例时走原 WebSocket 通道。[联调记录](connection-and-auth.md) · [Centrifugo 退役条件](agent-platform-plan.md#实时通知)

| 接口 | 契约 |
| --- | --- |
| `GET /api/health`、`GET /api/server-info` | 检查就绪状态与公开配置。明确提示不可达、实例变化和协议版本不兼容 |
| `/api/auth/*`、`GET /api/me` | Axum 和兼容模式使用同一套账号与会话。登录、续签与单设备撤销按当前实例核验 |
| `GET /api/realtime/events` | Cookie 或 Bearer 鉴权，核对 `X-Expected-User`。首帧和后续变更仅含本账号 `{seq}`，空账号从 0 开始。约 15 秒一次心跳，撤销会话时关闭相应连接 |
| `GET /api/realtime/token` | 兼容旧客户端。校验登录后签发短期连接 JWT。`sub` 取本实例的用户 ID，响应禁止缓存 |
| `POST /api/light-apps/spaces/:id/items` | 提交 `requestId`、空间 `version`、`itemGrant` 和一次 `change`，支持 `add`、`check`、`rename`、`remove`。只读成员返回 403，失去访问权返回 404，版本或授权编号冲突返回 409 |
| `POST /api/speech` | 启用 NeuTTS 后，提交单段 `{text, speaker?}`，最多 320 个 UTF-16 码元。音色为 katy、rick 或本账号的自建音色 ID。每账号同时合成一段，返回禁止缓存的 WAV |
| `GET / POST /api/speech/voices` | 列出本账号的自建音色 ID 和名称。创建用 multipart 提交 id、name、transcript、reference，同 ID 同内容重试返回原记录 |
| `DELETE /api/speech/voices/:id` | 按账号与音色 ID 删除自建音色、录音与原文，返回 204 |
| `POST /api/conversations/:id/messages` | 接收 `clientMessageId`、消息内容、附件引用、回复目标和结构化提及。成功返回服务端消息 ID、顺序号和版本 |
| `POST /api/conversations/:id/message-receipt` | 实例声明 `capabilities.messageReceipt` 时，仅用原 `clientMessageId` 查询当前发送者在本次成员区间内的正式消息。查到返回 200 和消息，缺失或超出区间返回 204。该查询只读，使用原消息接口显式重试时仍复核完整载荷 |
| `GET /api/sync?after=…` | 返回按当前身份过滤的变更页、下一游标和更多页标记。游标失效时先取可见快照，再继续增量 |
| `GET /api/conversations/:id/messages` | 按成员可见区间分页，解析合法的引用与附件。移除成员后只返回必要的清理信息 |
| `GET /api/personal/attention` | 助手标题按本人身份读取待决定、异常、临期和执行中的数量及下次状态变化时间。打开主页时按需读取 `/api/personal`，来源定位沿用原对话的消息权限 |
| 任务、邀请、审批和设备回执 | 以稳定操作 ID 和预期版本提交。重复提交返回原结果，同 ID 载荷冲突返回 `409`。拒绝和过期形成可展示的终态 |

~~~mermaid
sequenceDiagram
    participant C as 客户端
    participant H as 实例业务入口
    participant B as 业务库
    participant Q as 后台调度
    participant N as 实例通知分发器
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
- **通知**。Axum 汇总本地写入计数和 SQLite `data_version` 的变化，按会话复核有效期并读取 `auth_changes` 中当前账号的最新序号。慢读者只保留最新提示。Node 分发器消费 `auth_outbox` 并兼顾旧版个人频道 `personal:#<userId>`，旧通道重试期间 SSE 继续工作。单独运行 Hono 时由同一分发器负责内置流。[Axum 事件流](../crates/control-plane/src/events.rs) · [兼容分发器](../packages/auth/outbox.ts) · [客户端](../packages/client-runtime/events.ts)
- **恢复**。订阅建立后立即补拉，补拉期间继续合并新提示。按消息 ID 和版本去重，在本机写入整页结果后才前移游标。重连、切回前台、发现序号缺口和流式回复长时间无进展时执行对账。短暂丢失最后一条提示时，通过低频前台对账找回。删除和撤权用清理事件同步。
- **退出**。撤销业务会话，停止签发连接令牌，断开对应设备的连接。每次补拉独立验权。过期通知不能换取正文。移动端进入后台后允许连接被回收。

## A5 群消息进入 Agent 的路径

查询本人的群列表、待处理邀请和私有任务只能在本人私聊执行。群内公共助手由社群预算承担，私人助手由主动委托人承担，受托操作沿用委托的预算范围。

[产品规则](PRODUCT.md#p4-人和-agent-的群聊)在服务端执行。客户端可以离线。实时通知、重连补拉、已读回执和客户端渲染都不会创建 Agent 任务。

### 接收与路由

1. **验证输入**。按登录身份解析真人参与者。Agent 输出只能由受信的执行模块提交。校验成员当前有效、回复对象属于本群且可见，将点选的提及解析为参与者 ID。引用块、纯文本昵称、系统事件和历史重放不得伪造提及。
2. **确定目标**。对真人新消息，取结构化提及与直接回复指向的 Agent 的并集，再与已加入且本次可用的 Agent 取交集。普通消息仅写历史。助手间显式委托走任务入口，携带根任务、父任务、目标、剩余轮次与取消状态。对重复路径、预算耗尽或已取消的委托及时终止。
3. **原子接收**。同一业务事务写入消息、变更、待发通知和每个目标的唤醒记录。每条记录绑定来源消息、目标 Agent、触发者、当前成员区间和授权版本。唯一键 `(sourceMessageId, agentId)` 防止重复唤醒。主动重新生成另建请求。客户端重试只取原提交结果。
4. **按范围排队**。对同一群、同一 Agent 的唤醒按消息顺序执行。不同群或不同目标共享有并发上限的执行池。任务开始时重查成员、授权和来源，成员变动期间不沿用过期的授权快照。同一条消息唤醒多个助手时，实例按每个目标助手分别选择执行设备。公共助手限用已配对的社群设备，个人助手限用获准的个人设备。群成员资格和设备执行授权分别核验，传给设备的材料限于获准步骤。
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

**恢复边界。** 设备按模型轮次和工具调用保存进度。实例按稳定执行编号、操作编号和领取版本协调接续。执行设备失联时，先核对在途操作的回执，保留已确认结果，拒绝过期租约的提交。只有在授权范围内、具备所需能力的客户端才能领取后续工具步骤。依赖原机权限的操作等待原设备。等待期间释放 Worker，恢复时复核截止时间、撤销与取消。设备本地备注与服务端记忆分开，按实例与个人账号保存。

**换机与撤权。** 执行记录绑定最初委托、助手、对话、来源和付款主体，另存当前领取设备、租约版本和授权版本。换机时更新领取记录，沿用原执行、预算和已完成的操作。实例在领取、续约、回填、外部写入前和投递时复核授权。撤权后的迟到回执只供核对已发操作。旧记录按原绑定校验后才可移交。[当前执行绑定](../packages/agent/insights.ts) · [现有领取协议](../packages/devices/dispatch.ts)

**应用开发任务（设计目标）。** 本机直接预览和测试。跨设备构建时，实例按应用和源码版本登记提交，指定客户端领取获准的材料并执行构建和测试。同一提交的重试复用原编号，任务结果独立于聊天租约保存。手机按编号恢复进度、诊断和预览入口。发布时复核权限、版本和对应的检查结果。退到后台后，继续生成修改须遵守本轮接续授权。[原有交接实验](mobile-app-research.md#手机驱动服务端工具)

个人助手直接生成简单交互内容。复杂改动委托给开发助手，按应用标识定位开发对话，关联来源请求、开发副本、构建和测试记录。开发助手单独配置模型、工具和预算，可检索源码、模板及 SDK 文档，执行修改、依赖管理、编译、测试和迁移。应用日常使用与开发分别构造上下文，委托时复核所需资料的访问范围。

预览环境使用独立测试数据和模拟外部服务。执行设备在本机收集测试版本的页面结构、运行错误和操作结果，复杂场景交给该设备上隔离的 Chromium 检查布局、交互和重新载入。开发助手根据诊断修复并复测。补充需求、暂停、停止和恢复沿用任务控制。

**实例模型调用恢复。** 一次逻辑调用使用稳定标识关联实际发送尝试。设备交接、定时重试、进程重启和客户端重连都沿用这层关联。发送前复核权限并预留额度。已发出且费用未知时保留预留，原调用进入待核对状态，其他重试编号也要命中该记录。按可关联的回执结算或释放一次，已完成的结果只重试投递。此规则覆盖无额度上限的直连、网关、设备委派、附件识读和轻应用的实例模型请求。[费用待核对](PRODUCT.md#模型与用量) · [恢复验证](agent-platform-plan.md#实例模型)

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
- 提醒直接生成到期通知。需要工具时，实例按计划登记到期执行，指定客户端领取并在本机检查。领取前核对技能版本和可用能力，必需技能失效或授权缩小时先暂停并给出原因。条件监测分别记录上次实际检查和通知时间，区分等待设备、检查失败、等待用户、未变化和已满足。相同条件的连续命中合并，手机恢复后可读取其他设备已提交的结果。
- 暂停计划阻止后续领取。用户显式停止时，向当前执行和子任务传播取消。永久失败或预算耗尽时进入可见失败态，保留可操作的原因。需要确认或设备回执时，使用 Pi 休眠、信号与截止时间保存等待点，重启后恢复。到期后拒绝迟到确认。
- 结果持久化后再投递。业务消息可以按原消息 ID 重试。外部接收方已接收但本地缺回执时标记为「结果待核对」，先查询远端记录或请用户核实。只有确认未送达或目标支持幂等请求时才自动重发。

### 工具和设备

执行设备按本机能力、用户授权、应用范围和当前任务构造工具表。客户端通过 `beforeTool` 检查直接调用与嵌套调用，在实际操作入口再次检查。`modelTools` 控制模型能看见哪些工具，`agent.callable` 列出可被嵌套调用的工具，二者都要覆盖授权测试。实例通过 Pi AI 适配已配置的模型，模型返回的工具请求按原调用编号交回设备。客户端提交共享操作时，实例另行检查权限、预期版本和操作编号，正式结果以业务事务回执为准。

技能保存为版本化的说明、输入约束和所需能力清单。内置技能、模块技能、个人技能按所有者和稳定 ID 区分。只在选用时加载对应版本，每次执行都检查当前授权。通过工具适配器接入网页搜索、附件读写、MCP 和设备操作。附件用服务端分配的 ID 定位，网页与文件正文作为外部数据传入。Android 以 Kotlin 日历插件作为首个设备适配器。

客户端的 Pi Code Mode 按需启动 QuickJS WASM Worker，按用途控制模型工具和允许的业务接口。宿主限制内存、总时长、最大轮次、并发、工具次数和输出。技能只引用注册能力，载入时和运行时分别校验。模型编写的脚本通过受控工具读取文件或网页。

**可选 Linux 环境。** 分别记录发行包支持、用户启用和工具实际可用状态。Shell、Python 与依赖安装按本机探测结果单独声明。环境只挂载本次获准的工作目录，应用正式数据保存在独立分区，系统能力和外部操作继续由宿主复核。中断先核对回执，停用后撤回能力并释放进程。安装失败、重置和卸载都要验证日常应用可独立打开。[平台验证](agent-platform-plan.md#手机上的可选-linux-环境)

有外部影响的调用先保存操作意图。确认记录绑定发起账号、操作对象、最终参数版本和过期时间。恢复时重新检查权限、工具可用性与参数，过期或不匹配则终止或重新申请。仅对可安全重放的操作启用 Pi 的自动重试。设备端持久化操作 ID 与日历事件引用。若设备写入后在保存回执前崩溃，先查询目标，状态不明时要求用户核对。

## A8 可验证性

**本机轻应用例外（设计目标）。** 实例普通聊天照常保存用户已发送的消息。生成轻应用时使用独立的内容通道，源码、运行状态、开发记录和恢复点由本机持久化。远程生成按请求流式转交所选材料，实例只记录必要的授权、计量、状态与去重信息。应用正文与工具结果须在进入消息、设备日志、模型轮次存档、记忆和诊断前分流。其他设备只拿到原对话中的提示。本规则也适用于失败重试、后台接续和附件预览。[现有设备日志](../packages/agent/device-journal.ts#L43) · [轮次记录](../packages/agent/run-content.ts#L33)

推理网关在每轮请求时采集上下文构成、阶段用时与服务商计量。上下文估算按序列化后的 UTF-8 字节数除以 3 逐项向上取整，排除思考块。Pi 发起请求时保存当轮的应用指令、工具定义与可见消息，响应结束后保存可展示的回复和工具调用。主对话和话题共用此路径，设备模式在网关采集。请求与响应按轮压缩到 `agent_round_content`，与进度和用量分开。进行中的思考正文从当前流读取，结束时一次保存。[共享数据契约](../packages/contracts/agent.ts)

客户端通过 `GET /api/conversations/:id/insights` 读取最近 24 次调用，向前翻页用回复序号 `before`。开启思考展示后，个人对话用 `thinking=1` 读取文本，前台有正在执行的回复时每 750 毫秒刷新最近 4 次。`GET /api/agent/runs/:runId?content=1` 按需读取逐项正文。省略参数时返回原有统计或结构。两条路径核对执行发起人和当前成员可见区间。群聊、运营会话和定时任务只提供原有明细。

OpenAI 兼容的 Completions 和 Anthropic Messages 使用 Pi 提供的可见思考文本。Responses 只提取明确标记的 `summary_text`。凭据、签名、密文、受保护的设备数据和附件读取结果由服务端过滤。更新前的已完成服务端调用按本人私聊与请求 ID 只读查询 Pi 存档，逐轮核对计量记录中的输入摘要。匹配失败、旧设备日志缺失或原模型没有返回正文时，界面标记相应缺口。[正文投影](../packages/agent/round-content.ts) · [存档读取](../packages/agent/run-archive.ts)

私聊主对话与话题通过 `GET / POST /api/conversations/:id/context` 读取和更新上下文策略。服务端检查所有者及版本，冲突返回 409。接收消息入队时把策略固定在执行记录中，设备领取、进程恢复和跨端接续共用该快照。历史起点和条数在可见范围内筛选，记忆与隐私规则继续作用于实际提示内容。

实测区分模拟、直连与网关，保留环境、样本量及延迟分布。用量与性能报告只使用统计数据。

用实例、会话、消息、任务、执行与操作 ID 关联诊断记录。记录队列等待、模型首字、工具耗时、拒绝原因、补拉数量、投递延迟、重试和用量。监控只保留必要元数据，日志排除密码、令牌、原始对话、私人记忆和工具敏感参数。

接口级回归覆盖空白模块启动、角色撤销、重复请求、消息乱序、跨库提交中断、成员变化、历史回填、计划重入和外部写入失联。测试使用可推进的时钟和可控的模型、设备、通知适配器。再用真实模型和三端联调覆盖同一流程，核对[产品验收](PRODUCT.md#p8-模板与版本范围)及[异常场景](PRODUCT.md#p9-验收时还要试什么)。

## A9 参考实现与取舍

以下是静态核对的固定版本。Value Brand 的授权与数据隔离由本平台实现。

| 设计问题 | 参考实现与本项目采用的做法 | 源码 |
| --- | --- | --- |
| 手机创建应用 | Pi Roam 的 HTML Widget 直接载入一份 HTML，隔离页面通过宿主同步状态和回传错误。完整应用由插件登记界面，构建工具将 TSX 打包成浏览器脚本。评估手机端时分别验证生成、构建、页面执行和状态同步。 | [HTML Widget](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam/plugins/html-widgets/README.md#L10-L51) · [应用入口](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam/docs/recipes/rc-team/web.tsx#L52-L74) · [插件构建](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/chord/src/node/plugins/build.ts#L206-L231) |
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
