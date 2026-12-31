# 跨端 Agent 应用平台重构

2026-12-31 定稿。合并[四端应用提案 #2](https://github.com/CaiZongyuan/value-brand/issues/2)和[后端提案 #3](https://github.com/CaiZongyuan/value-brand/issues/3)的实施顺序。产品行为与验收以 [P8](PRODUCT.md#p8-模板与版本范围) 和 [P9](PRODUCT.md#p9-验收时还要试什么) 为准。交付结果按[批次约定](development-plan.md#pm-和子代理怎样协作)另记集成提交。

首批从「去京都五天要带什么」开始。用户能在原生对话里勾选清单、保存并断网重开，同时用相同账号验证 Axum 与 Hono 的同步和消息回执。随后在家庭协作中移交首个业务写入，再推进个人与社群设备、应用开发和服务端切换。[四批交付与验收](#跨端与基础设施共同交付)

## 已定架构

| 范围 | 责任归属 | 交接条件 |
| --- | --- | --- |
| 服务实例 | Rust/Axum 模块化单体接手共享业务、授权、调度、预算与投递。沿用 SQLite WAL、本地文件及可选对象存储 | Hono 先交付新契约。按业务事务交接写入权，关联的通知、回执和恢复任务一起验证。[决策 0019](adr/0019-axum-control-plane.md) |
| 账号与通信 | Rust 服务独立处理认证、消息和同步，SSE 发送变更序号 | 所有 Pi Worker 退出时仍能使用核心服务。旧会话迁移和旧通知通道分别验收。[决策 0021](adr/0021-independent-instance.md) |
| 助手执行 | 客户端运行 Pi 工具循环和插件，按需调用系统能力或本机沙箱。实例负责排期、模型请求和结果投递 | 领取版本有效才能提交。工具步骤只能由获准设备执行，缺少设备时等待，失联后核对上一份回执。[决策 0023](adr/0023-client-tools.md) |
| 设备授权 | 个人助手使用本人授权的设备，公共助手使用社群独立登记的常开电脑。手机按平台条件提供可选 Linux 环境 | 个人与社群的权限、连接、资料和预算隔离。普通应用在默认安装中可用。[决策 0024](adr/0024-community-execution.md) |
| 模型接入 | 默认多渠道直连，唯一可选网关为 New API。实例负责授权、预留和结算 | 已发出但费用未知的请求先核对，覆盖所有额度策略。迁移时核对网关余额和未决操作。[决策 0022](adr/0022-model-channels-and-settlement.md) |
| 四端应用 | Value Brand 定义应用与插件契约。React、Compose、SwiftUI 按共同目录渲染，复杂内容走隔离宿主 | 一份样例核对数据、动作、授权与恢复。宿主支持某项能力时仍需独立检查访问权。[决策 0020](adr/0020-app-contract-and-renderers.md) |
| 私人和共享数据 | 本机应用由创建端保存。明确选中的协作内容复制到指定数据空间，服务实例管理该空间的版本与成员 | 用独立标记核对原件、共享副本和开发记录的范围。共享空间撤权后拒绝旧页面操作。[决策 0016](adr/0016-local-first-apps.md) |

## 四端接口

共享协议从现有 [contracts](../packages/contracts/) 演进。REST 用 OpenAPI 描述，消息内容、操作和事件用版本化 JSON Schema 校验。每种数据结构只维护一份源定义，生成或校验四端绑定。继续以实例和登录身份划分缓存，实例地址变化时按 [P2](PRODUCT.md#p2-账号和入口) 重新登录。

- `AppDescriptor` 声明应用标识、版本、兼容组件、已登记的操作和降级入口。受信插件经管理员启用后按权限发现。停用时撤下入口和工具，保留数据及恢复依据。
- `UiBlock` 关联消息、内容版本、组件目录摘要、状态引用和备用文字。焦点、滚动位置和临时展开状态留在当前设备，持久记录由对应数据空间管理。
- `ArtifactRef` 引用不可变内容版本与摘要。脚本只通过绑定当前内容和打开实例的受限通道请求操作。关闭、换版或撤权后旧通道失效。验证来源伪造、越权请求和直接访问设备桥均被拒绝，隔离失败时只显示静态内容。[已有脚本隔离](adr/0017-widget-runtime.md)
- `ActionIntent` 带稳定操作编号、目标范围、预期版本和参数。身份取自受信宿主或登录会话。重试先复核权限，同编号同内容复用回执，同编号不同内容或版本冲突返回明确错误。需要本人批准时，将批准绑定到确切操作、参数、版本和期限。
- `EventEnvelope` 关联已提交的变更与获准读取的资源。账号同步游标、单次执行的进度和数据版本分别推进。重连按已保存位置恢复，历史已过期时重取授权快照。临时文本片段允许合并，正式回复和工具回执可重新读取。

## 客户端工具迁移

现有设备模式已经在客户端驱动 Pi，但只有六种本机工具走设备处理，其余请求仍可能在实例执行。按调用去向逐项替换，覆盖助手、应用插件和定时任务三个入口。[当前工具表](../packages/contracts/device.ts) · [客户端循环](../packages/device-runtime/core.ts) · [服务端分派](../packages/agent/device.ts)

1. **设备领取。** 实例按账号、任务、用途和有效期检查设备授权。客户端按本机能力与系统权限生成可用工具表，执行前再核验。原机独有的文件、日历或外部账号保留原设备绑定。浏览器遇到跨域限制或缺少本机能力时，提示改用获准的安装版。
2. **实际执行。** 设备直接执行文件处理、脚本和原生操作，直接连接获准网页或外部 MCP 服务。远端 MCP 的实际服务逻辑由对端处理。旧版实例保管的外部凭据由用户在执行设备重新连接。实例保留模型密钥和预算，处理共享业务的读写、权限与回执。以预约为例，客户端决定提交哪份申请，实例在事务内核验资格和余位。[插件入口](../packages/light-apps/widgets/plugin-routes.ts)
3. **恢复与升级。** 切换前让旧版服务端停止领取新任务，核对在途操作和未决费用。保留原计划、期限和已通知状态，待指定客户端后恢复。外部操作已发出而结果未知时先查原回执。错过的多次查价合并成一次仍有效的检查，取消、过期、换号或撤权后拒绝旧请求。[查价调度](../packages/light-apps/watches/worker.ts) · [设备交接](../packages/devices/dispatch.ts)
4. **验收。** 分别从对话、轻应用和定时任务请求同一个受控测试站点，核对请求来源、参数范围与回执。覆盖客户端被系统挂起、只有另一台获准设备在线、全部离线、重启和回执丢失。验收时单独统计模型请求、业务 API 和外部工具请求，实例发起的外部工具请求应为零。[P9](PRODUCT.md#p9-验收时还要试什么)

**兼容已有工程。** 盘点项目清单中的自定义函数及其数据。遇到请求实例执行脚本的旧接口时，先核对原有状态、权限和未决回执。纯计算移交客户端沙箱，涉及共享记录的部分改用有明确权限和版本检查的业务接口。无法安全映射时保留原项目和数据，标出待迁移的能力，防止试用成功后在正式使用中把代码发送到实例。[项目清单](../packages/light-apps/projects/contract.ts)

### 社群执行设备

现有登记随个人登录失效，设备分派只接受本人私聊。新协议由管理员配对社群电脑，单独发放设备凭据。现有个人登记继续按登录会话撤销。管理员退出个人账号后，社群电脑可继续值守。社群停用、设备撤权或授权到期时，原凭据和旧租约失效。[注册实现](../packages/devices/registry.ts) · [分派条件](../packages/devices/dispatch.ts)

用同一条群消息分别点名个人助手和活动助手。按各自的唤醒记录选设备、限制可见材料并核对付款主体。活动助手查票走社群外部账号和社群预算，运营分析沿用运营预算。对照个人目录、社群目录及工具回执，验证撤权、离线、过期、退群重入和迟到结果。社群设备全部离线时只保留等待记录。换机前把旧版执行绑定中的设备信息与委托身份分开，校验原授权后再移交。[群聊回归](group-chat.md) · [执行绑定](../packages/agent/insights.ts) · [付款主体](../packages/model-gateway/accounts.ts)

### 手机上的可选 Linux 环境

默认安装先验证原生工具、QuickJS 轻量脚本、应用预览和离线重开。具备发行条件的安装包允许用户另行启用 Linux。按端验证运行环境、Python、Shell 和依赖安装，公开能力以实测结果为准。日常应用的发布和使用独立验收。[工具与设备](ARCHITECHTURE.md#工具和设备)

| 平台 | 参考路径 | 单独记录 |
| --- | --- | --- |
| Android | 验证 PRoot、原生加载器和 Alpine 文件系统的打包与启动 | CPU 架构、安装增量、文件授权、低存储失败恢复、后台回收 |
| iOS | 验证 iSH 与 Alpine 文件系统，分别构建模拟器和真机版本 | 签名与发行条件、包兼容性、进程中断、前台恢复 |

上述实现来自 OpenMinis 源码，作为端侧验证候选。两端均需测量首次启动、峰值内存与空闲占用，检查取消、重置、停用后原有应用数据可用。只有设备实际启用的工具才能领取任务。[构建依赖](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/BUILDING.md) · [Android 加载器](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/deps/build_proot.sh#L333) · [iOS 构建](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/deps/build_ish.sh#L14-L23)

## 对话内交付应用

**创建和试用。** 用户在主对话、独立话题或个人模式提出制作需求，直接得到可操作的回复。现有聊天入口会把部分需求转到制作页。迁移时复用已有开发流程，把试用结果送回原消息。显式打开制作页、使用 /app 或连接旧实例时仍有对应入口。仅咨询方法时返回说明。涉及额外本机材料和接收方变化时先核对。[私聊入口](../apps/web/Chat.tsx) · [个人模式](../apps/web/PersonalChat.tsx) · [现有引导](../packages/light-apps/guidance.ts)

**保存和修改。** 在旅行记账本里录入一笔实际消费，展开、收起、重复保存、离线重开，检查只有一个应用和一笔消费。说「再记一笔」只更新记录，说「加上多人分账」则更新开发副本。源码、依赖、测试结果和历史版本按需展开。首存沿用真实试用数据，自动检查使用独立测试数据。新版确认后沿用当前账目，失败或放弃时仍可使用原版。[试用与发布](../packages/light-apps/widgets/Studio.tsx) · [开发话题](../packages/light-apps/widgets/topics.ts) · [应用标识](adr/0015-app-identity.md)

**呈现和授权。** 常用卡片、图表和表单由宿主按当前主题绘制，特殊交互按需打开隔离页面。用户只需说「加上查价提醒」，助手沿用原应用，连接外部服务时由宿主展示授权。项目文件、依赖锁和测试沿用现有项目契约，打包、预览和自定义函数在执行设备运行。列表只取标题、图标和摘要，离开后保存草稿和位置并释放空闲页面。[轻应用协议](../packages/light-apps/widgets/protocol.ts) · [项目契约](../packages/light-apps/projects/contract.ts) · [渲染决策](adr/0020-app-contract-and-renderers.md)

### 参考实现

- **OpenMinis。** 客户端把工具表发给模型，在设备上分派调用。Android 的 PRoot 和 iOS 的 iSH 可连接本机原生处理器。iOS 计时器依赖进程存活，错过的执行在恢复后按规则处理。Fioly 沿用端侧分派，跨设备领取和实例额度由本项目提供。[Android 分派](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/src/android/app/src/main/java/com/openminis/app/ui/chat/ChatViewModel.kt#L15537-L15587) · [原生调用](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/src/android/app/src/main/java/com/openminis/app/sandbox/NativeOffload.kt#L17-L28) · [iOS 定时恢复](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/src/ios/Agent/Jobs/ScheduledJobRunner.swift#L6-L16)
- **Pi Roam。** 助手生成一份 HTML、CSS 和脚本构成的 Widget，隔离页面负责显示，每次改版保留源码，共用一份服务端 JSON 状态。完整应用由可信插件注册 React 视图。隐藏页面可能继续运行脚本并占用订阅。[Widget](https://github.com/earendil-works/pi/blob/58ac65df2476a35430267a9d0c77fb9f9cb9a5a4/apps/roam/plugins/html-widgets/README.md#L10-L46) · [应用登记](https://github.com/earendil-works/pi/blob/58ac65df2476a35430267a9d0c77fb9f9cb9a5a4/apps/roam/docs/apps.md#L3-L30) · [隐藏页面](https://github.com/earendil-works/pi/blob/58ac65df2476a35430267a9d0c77fb9f9cb9a5a4/apps/roam/docs/page.md#L142-L151)
- **Meta Muse 与 nanoMuse。** Meta Muse 让行程表、开销看板等成果从对话中独立打开，批准和凭据交给宿主控件。其专属云端虚拟机承载每位用户的整套执行环境。nanoMuse 在 Android 上让半屏预览和全屏共用一个页面。上述资料用于核对机制，资源成本需在同一设备和任务上另测。[Muse 交互](https://muse.ai/blog/how-we-designed-muse) · [Muse 运行环境](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) · [nanoMuse 预览](https://github.com/nano-muse/nanoMuse/blob/81b6227008c29f8626936d4fb58df2207ff70c4e/android/src/android/app/src/main/java/com/openminis/app/ui/preview/WebViewHolder.kt#L17-L52)

## 跨端与基础设施共同交付

**准备。** 开工时固定本地 main 的完整 SHA、依赖和旧安装样本。记录旧接口、每张表和后台任务的负责人。将旧版请求、响应、错误、同步页和中断恢复做成同一组脱敏样例，供 TypeScript、Rust、Kotlin 和 Swift 回放。保留旧客户端的协议版本与路径，通过能力协商启用新功能。

跨端体验与基础设施同等优先。每批用同一场景同时验收两条线。Hono 提供四端联调环境，Axum 从独立数据快照开始。新客户端可先用旧服务验证，正式移交需通过对应的服务端和客户端检查。

| 批次与验收场景 | 四端体验 | 基础设施 |
| --- | --- | --- |
| 第一批 · 出行清单 | 在真实助手对话里直接勾选、保存、断网重开，四端回放同一份示例 | Axum 对照身份、同步页和消息回执，核查本机编辑产生的实例应用写入为零 |
| 第二批 · 家庭协作 | 两名用户在四端接续选中的条目，核对冲突和撤权，原私人清单留在手机 | 验证 SSE 和断线补拉，整批移交协作空间、写入回执和通知。关闭 Pi 后仍能协作 |
| 第三批 · 个人查价与社群查票 | 手机离线后授权电脑继续查价。公共助手在社群设备查票。独立验证手机可选 Linux 环境 | 验证设备授权、任务租约、模型多渠道、分账和费用待核对。核对旧计划恢复、一次提醒和迟到结果 |
| 第四批 · 对话交付应用与换版 | 旅行记账本在原对话里试用、保存和改版。社群插件验证跨角色审批。旧安装带数据升级 | 完成业务和认证移交，按兼容条件退役旧依赖。验收停机恢复、备份回退、资源预算和独立部署 |

### 首批并行工作

1. **手机原生清单。** 在主对话问「去京都五天要带什么」。四端用同一份清单内容和有限操作，分别跟踪消息版本、本机记录版本和页面更新序号。勾选、自填、重试保存、删除来源对话、断网重开后，只有一份保存记录。沿用已有登录、草稿和本机存储写入方。[对话入口](../apps/web/Chat.tsx) · [帧样例](../tests/native-chat-frames.json) · [本机存储](../packages/light-apps/store.ts)
2. **服务端只读对照。** 由现有认证入口核验一次身份。对冻结快照上的同一账号比较 Hono 与 Axum 的 `GET /api/sync`，覆盖普通和压缩分页、撤权与更新共存、合法序号间隔、错误游标和过期游标。再核对发送者本人在当前成员区间查询消息回执。旧服务装配会重排执行中的任务，即使关闭后台工作也只能在隔离副本上启动。[同步](../packages/auth/sync.ts) · [任务恢复](../packages/messaging/runs.ts)

### 后续批次的移交条件

**在共享空间汇合。** 用户选择清单条目，创建协作空间。另一账号按只读或编辑权限参与，同一账号在四端接续。核对重复操作、并发修改、断线补拉、移除成员及旧请求重放。保留现有整份状态写入的兼容入口，新业务按明确的操作与字段授权。[协作实现](../packages/light-apps/spaces.ts)

**从调度到计量。** 设备接续前，先在旧路径验证原工具回执、模型预留和投递可以独立恢复。随后将计划、设备领取、模型准入与结算逐项交给新服务，沿用同一执行和付款主体。个人设备与社群设备分别验证，手机 Linux 的发布资格单独记录。

**跨角色验证。** 用合成数据演练会员提交预约申请、获授权的教练确认。教练是业务关系。来自按钮、客户端助手工具和隔离内容的同一操作调用同一业务接口，提交时复核操作者、成员关系、内容版本、预期记录版本和确认范围。仅教练能批准，重复确认只生效一次。停用插件后拒绝旧页面和助手的新请求。四端核对同一份已发布内容、原有记录和角色可见范围。[应用与插件](PRODUCT.md#应用与插件)

**默认部署切换。** 分批验证消息与群成员可见区间、附件引用与配额、私人记忆撤回、会员与社群配置。用空白模板和社群模板分别演练新装、带数据升级、恢复和旧客户端重连。记录最低兼容版本、实际资源收益和回退条件，完成[独立认证](#登录与会话)及[通知迁移](#实时通知)后再将 Axum 设为默认入口。

## 实时通知

目标是单实例内置 SSE，移除 Centrifugo 部署依赖。业务变更、账号同步记录和待发通知同事务提交。SSE 仅提示最新序号，客户端按已有游标补拉，再按当前权限读取内容。通知合并、乱序或丢失后，重新连接和回前台都要主动对账。登录撤销时按会话关闭连接，独立的 APNs 和 FCM 唤醒继续检查资格。

1. 先发布能协商 SSE 的客户端。同源 Web 使用 Cookie，安装版和跨源请求沿用 Bearer 和账号校验。流连接单独设置心跳和超时，在域名与可信 IP 入口验证代理转发、慢连接和重连。手机沿用登录会话所属的补拉与游标提交路径，验证旧宿主兼容性。游标只记录变更处理进度，断网重开时另查消息正文和草稿是否可用。[客户端同步](../packages/client-runtime/index.ts)
2. 迁移期由一个分发器消费待发记录，按客户端能力投递。交接时停旧消费者，核对积压及迟到回执。旧安装版在前台失连后会轮询，后台仍依赖变更提示。旧版实时兼容期内保留对应通道。[客户端同步](../packages/client-runtime/index.ts) · [通知队列](../packages/auth/outbox.ts)
3. 覆盖最低支持版本后，复验双账号四连接、单设备退出、退群重入、断流重启、投票与无通知补拉。通过后移除旧 SDK、服务、实时专用反代路径、密钥与安装依赖，验证旧备份可恢复。旧版投票实验可用作同场景参照。[验证记录](m4-m6-plan.md#首轮集成结果)

## 认证与模型接入

以下为迁移条件与选型依据。代码核查基线为 `a0edf4a`。认证探针和容器记录来自不同环境，各自用于评估对应组件。

### 登录与会话

迁移期保留现有 Better Auth，通过受信的内部接口传递最小身份和续签响应。登录、邀请领取及会员登记继续由原事务处理。切换到成熟的 Rust 认证组件前，用存量样本验证密码登录、Cookie 续签、Bearer 优先级、同账号单设备退出、切换实例与升级回退。账号及会话只由一方更新。移交后移除 Better Auth，在隔离测试实例停掉服务端的 Node 进程，复验新旧登录、真人消息、协作清单、权限撤销和同步。再启动 Pi Worker，核对等待中的任务和调用回执。[认证入口](../packages/auth/index.ts) · [邀请事务](../packages/auth/invitations.ts)

- 官方 Better Auth 是 TypeScript 框架。仓库锁定 1.7.32。社区 Axum 实现 1.0.0-alpha.5 的兼容目标是 1.7.6，接口和表结构仍在演进。[官方文档](https://better-auth.com/docs/llms.txt) · [社区实现](https://github.com/better-auth-rs/better-auth-rs/blob/bc6e98a3cd835d60f29516593189b609c1e5b80d/README.md#L3)
- Windows、Node 24.18、内存 SQLite，七轮独立进程取两次垃圾回收后的 RSS 中位数。加载 Pi、Zod 和 SQLite 为 83.40 MiB，再导入现有三个认证入口为 117.79 MiB，初始化空账号库后为 127.01 MiB，最后一步含 TypeScript 加载和迁移。生产决策需对照完整部署的空闲内存、登录与验权延迟、执行进程重启期间的可用性。

### 实例模型

| 部署需求 | 接入范围 | 依据 |
| --- | --- | --- |
| 单一供应商、会员等级、个人与社群预算 | 默认由实例直连。平台管理授权、预留和结算，Pi AI 适配模型协议 | 现有账本已核对每日和每月上限。[账号策略](../packages/model-gateway/accounts.ts) · [计量](../packages/model-gateway/meter.ts) |
| 少量固定供应商 | 直连提供分渠道密钥、启停、模型选择和定价。每次请求锁定渠道、上游模型、协议和价格版本，同名不同价使用不同标识 | 当前目录允许不同地址和协议，密钥由全目录共用。[模型目录](../packages/model-gateway/catalog.ts) |
| 存量网关、独立渠道池或加权余额 | 唯一可选集成为 New API。沿用账号映射、渠道管理、目录刷新、网关余额检查与未决回执。区分外置网关与随实例安装的网关 | 既有用户的余额和授权依赖网关。历史容器空闲总内存由 118 增至 226 MiB，每组约 31 秒、6 次采样。[部署记录](m4-m6-plan.md) · [网关验证](../packages/new-api/README.md) |
| 本机订阅聚合与动态路由 | 暂缓 Magpie 专用集成 | Magpie 可聚合来源和转换协议。其按密钥预算使用估算，仍需平台处理主体、预留和核对。尚缺同负载实测。[接入说明](https://github.com/yetone/magpie/blob/f476877781073cfed00ac5a7fed80ff3bd7a706c/docs/integrating.md) · [预算实现](https://github.com/yetone/magpie/blob/f476877781073cfed00ac5a7fed80ff3bd7a706c/internal/budget/budget.go) |

**切换渠道。** 先用两家供应商的同名模拟模型核对实际目的地、凭据、价格和用量。已启用 New API 的实例沿用原模式，网关故障时暂停该路径的新调用。迁移前核对在途执行、未决授额、历史账本和上游余额，按新渠道重新配置凭据。旧网关余额由原网关结算。[现有约定](adr/0012-model-access.md)

**费用待核对。** 先在现有执行路径验证 [P9](PRODUCT.md#p9-验收时还要试什么) 的故障场景，随后对 Rust 与 Pi 组合重放同一批样例。当前无上限直连在中断后可能重发，定时任务失败后可能换编号重试，轻应用模型请求使用临时执行编号。用稳定的调用标识关联每次尝试，重放同一回执后核对请求、预留、结算和正式投递次数。保留轻应用正文的本机存储边界。[计量检查](../packages/model-gateway/meter.ts) · [计划重试](../packages/personal/scheduler.ts) · [轻应用请求](../packages/agent/widget-model.ts)

## 技术验证与切换

- **原生工具链。** 固定 OpenUI `bc6ce32`。Swift 包要求 Swift 6.4 与 Xcode 27+，`openui-compose` 1.3.1 发布包引入 Kotlin 2.4.21 和 Compose 1.12.1。分别构建上游样例与现有安装目标，验证旧内容、无障碍、流式结束和未知组件回退。Rust 客户端核心与 UniFFI 先用同一组帧离线回放，比对取消、缺帧、重试和跨语言开销。[Swift](https://github.com/thesysdev/openui/blob/bc6ce32001122192aefd327786685fc941cc9ad5/packages/swift-lang/README.md) · [Android 依赖](https://repo.maven.apache.org/maven2/com/openui/openui-compose/1.3.1/openui-compose-1.3.1.pom)
- **执行隔离。** Pi Roam `58ac65d` 要求 Node 26.15.1 以上，项目基线为 24.18。用独立进程和公开插件验证身份、授权与恢复。让一条真实 Pi 执行经历手机关闭、桌面确认、执行进程崩溃、显式取消和旧领取者回传。检查已完成的工具回执和最终消息。[包配置](https://github.com/earendil-works/pi/blob/58ac65df2476a35430267a9d0c77fb9f9cb9a5a4/apps/roam/package.json#L130) · [执行恢复](https://github.com/earendil-works/pi/blob/58ac65df2476a35430267a9d0c77fb9f9cb9a5a4/apps/roam/plugins/harness/runtime.ts#L298-L302)
- **写入移交。** 按业务列出关联表、触发器、调度器和消费者。特别核对消息写入连接上的临时推送触发器。先排空旧任务，协调备份业务库、Pi 库、文件、密钥和已启用的网关卷。在副本演练升级和恢复。仅当旧版能读回新写入并接续未完成任务时直接回切，否则停写后前滚修复或按演练恢复点对账。[手机推送](../packages/auth/mobile-push.ts) · [部署与恢复](self-hosting.md#更新和恢复)
- **集成验收。** 按同一数据、权限策略、模型模拟延迟与 4 核 4 GiB 限额，分别改变通知方式和控制面实现。先过旧端兼容、重复提交、撤权、费用和故障回归，再比较整机内存、CPU、P95/P99 与恢复时间。Hono 使用 CLI 复验，Axum 回放同一批契约，长连接另做进程级验证。分别记录 Web、Electron、Android 和 iOS 的构建、模拟环境与实机结果。[群聊回归](group-chat.md) · [移动端计划](native-mobile-plan.md)

## 第三批与第四批集成记录

2027-01-01。第三批从 `9cad083f57d30a6f686746830f01232df97755f6` 开始，第四批沿用同一批次契约和已合入的 Rust 模块。17 个独立工作树参与开发和整合。合并应用对话 `c17ba28` 与平台功能后，在 `bb8a40ff9435ca3a04bf11ce4b102e07cc3e6f22` 的独立源码快照复验客户端和镜像。以下记录是本次验收结果，上文列出的后续切换条件继续适用于仍由兼容进程处理的业务。

### 第三批交付

- **个人查价。** `6712411` 交付设备绑定、领取、开始检查和带版本回执。设备在本地访问报价，实例排期、核对资格和投递一次提醒。旧计划迁移时保留期限、历史和已有通知，等待本人指定设备。用受控报价服务和桌面桥测试适配器记录到设备请求 1 次、实例外部取价和模型调用均为 0。覆盖中途退出、迟到结果、回执重试、撤权和重启。[查价回归](../packages/light-apps/watches/index.test.ts) · [客户端](../packages/device-client/watch.ts)
- **社群查票。** `f09d2a7` 交付独立设备凭据、活动授权和持久队列。测试管理员退出后，值守电脑向临时票务站发送一次请求，丢失回执后重启并续交。模拟模型用量分别计入会员和社群账户，各 30 Token。授权范围为指定活动的只读余票，租约 30 秒，等待上限 15 分钟。[社群设备](self-hosting.md#社群查票设备) · [测试](../packages/devices/tests/community.test.ts)
- **客户端工具。** `d3e1ec7`、`b817557`、`ff8c6ef` 接通桌面 HTTPS、搜索、网页、只读 MCP、本机 QuickJS 和生成附件的确认流程。桌面适配器实测 Bing RSS、Microsoft Learn 网页和 MCP 查询。DuckDuckGo 返回 HTTP 202，当前网络仅验证了失败处理。Web 与手机受目标站点跨域策略约束。[外部工具](../packages/device-client/external.ts) · [设备交互](../packages/device-ui/device.test.tsx)
- **渠道与结算。** `6d5f8bf` 交付多渠道直连、价格快照、逻辑调用编号与管理员回执核对。两家同名模型、直连有额度和无限额、New API 适配器、计划中断、设备接续、附件和轻应用重试均使用隔离的模拟供应商与测试账本。恢复实例时同时恢复 `model-channels.key`。[用量核对](../packages/model-gateway/README.md#多渠道直连和费用核对) · [计划恢复](../packages/model-gateway/scheduler.test.ts)
- **可选 Linux。** `a48c459` 在 Windows 用 NDK 27.1 构建 ARM64 调试包，核验固定版本的 PRoot、加载器和 Alpine 资源。仅在应用打包、本人启用和运行探测都通过后登记离线文本或统计工具。标准包 26,127,171 字节，可选包 29,303,156 字节。x86_64 Linux 容器验证了八种预设 Shell 操作与 Python 求和。Android ARM64 设备实跑及发行条件待验，依赖安装关闭。iOS 已接入能力探测，iSH 启用仍需 Xcode 构建、真机隔离与发行验证。[Android 构建](../scripts/mobile-linux-android.mjs) · [iOS 检查](../scripts/mobile-linux-ios.mjs)

### 第四批交付

- **对话应用。** `b42e32d`、`dea855d`、`427522a`、`3283521` 合并原消息试用、开发话题、模拟检查、真实试用状态、版本恢复、本机函数和个人同步。多文件应用可分别选择应用、使用数据和开发记录。旧函数允许核对历史回执并迁移状态，新执行由设备沙箱处理。[原对话](../packages/light-apps/widgets/inline.tsx) · [个人同步](../packages/light-apps/projects/sync.test.ts) · [旧函数兼容](../tests/project-functions.jsonl)
- **Android 16 模拟器。** 使用独立包名和本地测试实例，登录开发账号，从原生输入框发送「做一个旅行记账本」。在原对话试用录入午餐 68.50 元并保存 v1。发送「再记一笔车费 11.50 元」，合计 80.00 元。发送「加上多人分账」，核准发送的材料后试用并发布 v2，2 人各 40.00 元。停止实例，重启客户端，从登录页离线打开本机应用，看到唯一一本账本、两笔支出和相同分摊。业务库中本机应用指令 3 条、普通助手任务 0 条、模拟模型调用 2 次。
- **跨角色审批。** `75e726e` 提供教练授权、发布时段、会员申请和审批，按钮、设备工具和隔离插件走同一业务接口。覆盖并发抢占、重复确认、授权变化、旧版本、停用和事务回滚。[业务服务](../modules/community/appointment-service.ts) · [授权回归](../modules/community/tests/appointments.test.ts)
- **服务端。** `af97434`、`30ad4c9`、`2d2514c`、`8a8e069`、`8a8128a` 提供认证、共享写入、真人消息、注册邀请和本地附件。`e3d2062`、`e22da26`、`cced5e2` 汇入进程监管、SSE 和受限回环转发。默认镜像由 Axum 接受请求。纯真人会话的消息、历史、已读和本机应用指令由 Rust 处理。助手唤醒、混合群写入、社群业务、计量调度、Web 和 S3 仍由私有 Node 进程处理。`--serve` 可在已初始化的业务库上单独运行核心 API。[启动与回切](self-hosting.md#协作写入与回切)

### 集成复验

| 检查 | 结果 |
| --- | --- |
| huacnlee/cargo `0.103.0-6`，`cargo fmt --all --check`、锁定构建、Clippy 和测试 | 33 项 Rust 测试通过。Hono 和 Axum 只读对照 59/59，SQLite 快照逐字节一致 |
| `pnpm exec tsx tests/compat/<场景>.ts` | `auth-http`、`registration`、`message-http`、`files-http`、`family`、`instance` 均通过。覆盖原 Cookie 和 Bearer、续签、撤销、跨实例、重启、成员可见区间、附件 Range 与同库回切。Linux 镜像强制中止私有工作进程后，核心继续读写，进程恢复后的重复提交返回原消息。[进程测试](../tests/compat/instance.ts) |
| `CENTRIFUGO_TEST_DOCKER=1`、`TEST_NPM_REGISTRY=1`，`pnpm exec vitest run --maxWorkers=3` | 1,392 项通过，5 项跳过。跳过 4 项 macOS 专用测试和 1 项需要 RustFS 可执行文件的测试。类型检查、Web 构建、Windows x64 便携打包及 10 项发版脚本测试通过 |
| Rust 写入模式 Hono CLI | 13 组 345 步全部通过。应用指令 15、清单条目 10、空间 51、手机 33、设备 20、核心 24、助手 26、会员 31、投票 37、轻应用 14、分享 24、工程 37、社群设备 23 |
| 移动端构建 | 标准与可选 Linux 版 Android 各通过 136 项 JVM 测试及 APK v2 签名验证。Lint 0 错误、5 条警告。iOS 预览资源构建通过，Swift 6 Linux 容器完成全部 App 文件语法解析及聊天、导航、会话与 SQLite、推送四组逻辑测试 |
| Linux amd64 部署 | 最终镜像摘要 `sha256:8c5368f6f4e5ea48ea6d2575ebca755ac5f072890f0cf784dcf42ed58c24e06a`。`deploy/test.sh` 在空白和社群模板上分别复验 SSE 新装、上版数据升级及旧 Centrifugo 安装升级。六组场景覆盖重入、并发锁、破坏性迁移失败恢复、手动回滚、损坏备份拒绝、空目录恢复，核对原会话、实例、消息、附件、待办和游标。[部署演练](../deploy/test.sh) |

仍需分别验证公网 TLS 代理、真实付费账单、真实票务账号、手机后台唤醒、ARM64 Linux 和 iOS 签名实机。仓库保留兼容入口供旧客户端及原有网关实例接续。

## 第二批集成记录

2026-12-31。以 `3e2aa59` 为基线，`aa3bc74` 固定条目操作和私有写入协议。三个独立工作树交付 Rust 事务 `c142f62`、通知和客户端同步 `8ff8eaa`、共享编辑器 `a753189`。Hono 入口与写入进程管理见 `615648f`。集成版本为 `4e2ca7d7c6519b13e2e48c3582a01e4e9dd8da61`。客户端和全量测试使用该提交的独立源码快照。

**家庭清单。** Web、Electron、Android 和 iOS 复用「应用」中的 React 协作页面。选取条目时重新生成空间内的条目编号。编辑按稳定编号定位，冲突后核对原值、本人修改和空间最新值。页面挂载期间保留断线输入，当前成员资格变化时清除待提交内容。旧版实例和轻应用仍可整份提交。[复制范围](../packages/light-apps/space-create.tsx) · [编辑器](../packages/light-apps/space-detail.tsx) · [交互测试](../packages/light-apps/Spaces.test.tsx)

**业务移交。** 本版镜像默认将协作写入交给 Rust，源码启动通过 `VALUE_BRAND_SPACE_WRITER=rust` 启用。Hono 与 Better Auth 负责登录、读取、输入校验和通知分发。Rust 持有协作事务，账号变更与待发通知随操作提交。沿用已有表和会话，切换时只启用一个写入方。[事务与故障测试](../crates/control-plane/tests/space_writer.rs) · [启动与回切](self-hosting.md#协作写入与回切)

| 复验 | 结果 |
| --- | --- |
| huacnlee/cargo `0.103.0-6`，工作区格式、锁定构建、Clippy 和测试 | Rust 12 项通过。`pnpm exec tsx tests/compat/compare.ts` 的 Axum 只读对照 58/58，快照逐字节一致 |
| `pnpm exec tsx tests/compat/family.ts` | Windows 和 Linux amd64 镜像均跑通 Hono → Rust → Hono。复用原登录会话，检查 Cookie 和 Bearer 的 HTTP 事件流、重复请求、版本冲突、撤权补拉及旧版整份写入。镜像测试关闭外网。[脚本](../tests/compat/family.ts) |
| 两账号、四会话 | 用四个共享客户端 `follow()` 实例连接同一 HTTP 服务，两个使用模拟的手机游标接口。邀请、接受、异端勾选、停止一条连接再补拉、移除后两条被撤权连接读详情均为 404。单设备退出另由[通知测试](../packages/auth/events.test.ts)覆盖 |
| `CENTRIFUGO_TEST_DOCKER=1` 下运行 `pnpm exec vitest run --maxWorkers=2` | 1,249 项通过，5 项跳过。另在 Rust 模式单跑协作、事件流和客户端同步共 46 项通过 |
| Rust 模式 `pnpm exec hono batch tests/<流程>.jsonl apps/server/index.ts --compact` | 关闭后台工作器，10 组 269 步通过。条目 10、空间 51、手机 33、设备 20、核心 24、助手控制 26、会员 31、投票 37、轻应用 13、分享 24。[条目操作](../tests/space-items.jsonl) · [协作授权](../tests/light-spaces.jsonl) |
| `pnpm typecheck`、`pnpm build`、`pnpm package:desktop`、`node --test scripts/release/release.test.mjs` | 类型检查、Web 构建、Windows x64 便携包和 10 项发布脚本测试通过。Web 与 Electron 的页面交互由组件测试覆盖 |
| `pnpm native:android :app:testDebugUnitTest :app:lintDebug --offline --max-workers=3` | 独立调试预览包通过 v2 签名检查。JVM 119 项通过，Lint 0 错误、5 条既有警告。唯一模拟器由另一会话占用，安装和设备操作待验 |
| `pnpm native:ios`、Swift 6 Linux 容器 | iOS 预览资源构建、Swift 源文件语法解析和聊天逻辑样例通过。Xcode 构建、签名与设备操作待 macOS 环境 |

**故障恢复。** 在隔离镜像中让 Rust 提交成功后丢弃回执并结束该进程。原请求返回 503，新进程按原编号重试读回已提交的版本，空间版本只增加一次。两位编辑者同时提交同一版本，一次成功、一次返回 409。数据库完整性和外键检查均通过。反向代理、手机前后台、实机升级及四端界面接续待设备验收。[连接联调](connection-and-auth.md#实时通信联调)

### 家庭清单资源测量

Windows 上的 Docker Desktop，Linux amd64，单容器限 4 核、4 GiB，关闭外网。业务库为 SQLite WAL，使用开发账号和模拟模型。以下测量均为零次模型调用。[预算与口径](ARCHITECHTURE.md#服务器资源预算)

- **空闲。** 两个容器分别使用空库和预置的 1,000 份合成清单，每份 20 项、3 人、1 条次日唤醒记录和 1 份微型模板。使用独立进程直接建样例库，重新启动服务并开启后台工作器，在线连接数均为零。预热 10 秒后每 5 秒采样一次，持续 5 分钟。Node 与 Rust 合计平均 RSS 从 128.49 增至 128.83 MiB，按原始样本计算增量 0.33 MiB。单核 CPU 增量约 0.007 个百分点，数据目录增量 3.59 MiB。
- **连续写入。** 关闭后台工作器，三名成员中两人交替勾选同一份 20 项清单。预热 80 次后经已认证的 Hono 进程内请求连续提交 1,000 次，全部成功，最终版本 1,081，保留 64 份回执。容器可写层上的管道往返 P95 为 6.74 ms，换用部署采用的 Docker 数据卷后为 3.61 ms，后者完整请求 P95 为 6.67 ms，采样数据目录峰值增量 4.00 MiB。
- **事务边界。** 在同一数据卷配置的隔离构建中，仅添加从申请写锁前到提交成功的计时，再运行 1,000 次。事务 P95 为 2.88 ms，含管道往返 P95 为 3.16 ms，含鉴权和序列化的完整请求 P95 为 5.69 ms。按进程 CPU 累计量折算，Rust 平均每次 0.35 ms，包含请求生成与采样的 Node 进程平均每次 2.83 ms。5 ms 预算适用于事务耗时。

## 第一批集成记录

2026-12-31。服务端对照以 `527c0d5` 为起点，清单契约和京都样例由 `3f61367` 固定。TypeScript 接入 `ad7e77a`、Rust `db9ef4b`、Android `612ae88`、iOS `fc4d05b` 均已合入 `2835feba229e8d0ff69cd697889a879ccb7b668e`。客户端复验使用该提交的独立源码快照。Rust 和 Hono 对照另在集成工作区复验。

**客户端。** 原生预览以 `VITE_NATIVE_CHAT=1` 启用。首次遇到清单时检查宿主的 `checklist: 1` 能力，旧宿主回退到完整对话。清单只投影到本人的主对话和独立话题。其他设备收到的建议要先点「在本机使用清单」才会创建本地记录。原生控件只发送操作和本机版本，写入复用 Web 与 Electron 的单次在途保存队列。存储失败可重试，冲突后需核对并重新加载。[契约](../packages/contracts/native-chat.ts) · [客户端投影](../apps/web/useNativeChecklists.ts) · [写入队列](../packages/light-apps/list-writer.ts) · [Android](../apps/mobile/android/app/src/main/java/com/valuebrand/app/ChatChecklist.kt) · [iOS](../apps/mobile/ios/App/ChatChecklist.swift)

**服务端。** 在仓库根目录运行 `pnpm exec tsx tests/compat/compare.ts`。脚本用临时实例完成登录、撤销和数据准备，再冻结 SQLite。Hono 每次核验一次会话，私有管道只向 Axum 传递已核验的身份和去掉凭据的请求。Axum 在同一只读快照回放健康检查、本人资料、同步和消息回执，生产流量继续由 Hono 处理。[路由](../crates/control-plane/src/lib.rs) · [对照脚本](../tests/compat/compare.ts) · [请求样例](../tests/compat/read.json)

| 复验 | 结果 |
| --- | --- |
| `cargo fmt --all --check`、`cargo build --locked --workspace`、`cargo test --workspace --locked`、`cargo clippy --workspace --all-targets --locked -- -D warnings` | 均退出 0，Rust 测试 4 项通过。Hono 与 Axum 的 58 组状态码和响应体一致，快照逐字节一致 |
| `pnpm typecheck`、`pnpm build`、`node --test scripts/release/release.test.mjs` | 均退出 0，发版脚本 10 项通过 |
| `CENTRIFUGO_TEST_DOCKER=1` 下运行 `pnpm exec vitest run --maxWorkers=2` | 1,183 项通过，5 项跳过，涉及 macOS 专用测试、RustFS 与外部 npm 仓库。覆盖原生桥接、共享 React 渲染器、重试、换号、草稿和本机 JSON 导出恢复 |
| `pnpm exec hono batch tests/<流程>.jsonl apps/server/index.ts --compact` | 9 组 259 步通过。核心 24、手机 33、设备 20、助手控制 26、会员 31、投票 37、分享 24、协作 51、轻应用 13 |
| 京都清单隔离实验 | 真实登录、Hono 和 Pi 对接本机模拟流式模型，使用共享样例中的提问和回复。生成调用 1 次。勾选、自填、保存、重开、导出和导入期间，实例 SQLite 的 `total_changes()` 增量和新增模型调用均为 0 |
| `pnpm native:android :app:testDebugUnitTest :app:lintDebug --offline --max-workers=3` | 调试预览包构建和签名校验通过。JVM 94 项通过，Lint 0 错误、5 项既有警告。Android 16 模拟器被其他会话占用，界面操作与离线冷启动待设备验收 |
| `pnpm native:ios`、Swift 6.0.3 Linux 容器 | iOS 预览资源构建、Swift 源文件语法解析和聊天逻辑样例通过。SwiftUI/UIKit 的 Xcode 构建、签名与实机验收待 macOS 环境 |

**本地构建缓存。** 此机使用 [huacnlee/cargo](https://huacnlee.github.io/cargo/) `0.103.0-6`。将主工作树的 `.cache/huacnlee-cargo` 放在当前进程 PATH 首位，用 `cargo -Vv` 验证。`cargo metadata --no-deps --format-version 1` 指向仓库共享构建目录。复验后该项目目录约 119.5 MiB，主树 `target` 约 9.1 MiB。两项按文件长度统计，跨项目依赖缓存单独计算。

## 重构前基线

2026-12-31 在 Windows 的共享工作区复验，HEAD 为 `329149b`，当时另有进行中的轻应用改动。下列结果覆盖当时的 Hono 和 TypeScript 路径。

- Hono CLI 分别运行 `pnpm exec hono batch tests/<流程>.jsonl apps/server/index.ts --compact`，`mobile-native` 33 步、`membership` 31 步、`light-spaces` 51 步、`polls` 37 步，合计 152 步全部通过。[双端登录与补拉](../tests/mobile-native.jsonl) · [会员](../tests/membership.jsonl) · [协作](../tests/light-spaces.jsonl) · [投票](../tests/polls.jsonl)
- `pnpm exec vitest run packages/auth packages/client-runtime/sync.test.ts packages/new-api packages/model-gateway packages/agent/agent.test.ts` 通过 11 个文件的 136 项测试，覆盖会话、旧通知适配、模型权限、网关操作和执行恢复。

定稿时另用 `80929dc844bb676d828bd4290ee507d09c7ef31c` 的独立源码快照及本机依赖复验。Hono CLI 运行 `mobile-native`、`device-smoke`、`light-spaces` 和 `widget-flow`，分别通过 33、20、51、13 步。下列 Vitest 范围通过 36 个文件的 373 项测试，覆盖现有群聊、设备、轻应用、计量与客户端路径。新架构的完成条件见 [P9](PRODUCT.md#p9-验收时还要试什么)。

~~~sh
pnpm exec vitest run packages/messaging/tests packages/device-client/host.test.ts packages/devices/tests packages/device-runtime/core.test.ts packages/light-apps packages/agent/widget-model.test.ts packages/model-gateway packages/client-runtime/sync.test.ts apps/web/PersonalMode.test.tsx apps/web/Chat.test.tsx modules/community/tests/assistants.test.ts --maxWorkers=3
~~~
