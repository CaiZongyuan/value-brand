# 运行拓扑与升级身份

图中实线为本轮追到的运行路径，虚线表示按配置启用。[部署决策](../adr/0021-independent-instance.md)提出的最终按需 Pi 进程仍有迁移工作。默认镜像先启动私有 Node，等它完成初始化并报告回环端口，Axum 才监听公网。运行中独立处理部分业务与首次冷启动依赖是两个验收场景。

~~~mermaid
flowchart LR
  W[Web React] --> C[共享客户端]
  E[Electron 主进程和预加载桥] --> C
  M[Compose / SwiftUI 预览和 WebView] --> C
  C -->|Cookie 或 Bearer + 预期用户| R[Axum 入口]
  C -->|本机试用和首次保存| L[(设备分区存储)]
  C --> D[获准设备的工具循环]
  D -->|审批后直接请求| T[网页 / MCP / 查价站点]
  D -->|领取和续约| R
  R -->|一次分派| N[回环 Node / Hono]
  R -->|身份与核心事务| B[(app.sqlite WAL)]
  R -->|本地文件| F[附件目录]
  N -->|账户策略 / 助手和社群事务| B
  N --> P[Pi 执行和模型适配]
  P --> X[(Pi 执行库)]
  P -->|审批与调用计量| B
  P -->|默认直连| U[供应商]
  P -.-> G[New API 自有库]
  G -.-> U
  N -.-> S[私有 S3]
  B -->|auth_changes| R
  R -->|SSE 序号| C
  N -.->|auth_outbox| H[Centrifugo]
  H -.-> C
~~~

## 五条端到端路径

| 路径 | 实际进程、身份和写入方 | 提交、失败与恢复 |
| --- | --- | --- |
| 登录与退出 | Axum 处理 `/api/login`、`/api/logout`、Better Auth 兼容入口、注册和会员邀请。Bearer 优先于 Cookie，实例 ID、用户、会话到期和预期账号一并校验。Hono 回切复用原表 | SQLite 立即事务创建或删除会话，设备绑定级联失效，断开提示独立重试。过期或换号必须先拒绝再续签。设备本机退出写代次标记，防密钥删除中断恢复旧登录。[Rust](../../crates/control-plane/src/auth/store.rs) · [Hono](../../packages/auth/index.ts) · [安装端](../../apps/web/sessionPersistence.ts) |
| 发消息 | 发送者来自已验证会话。默认历史、已读、纯真人私聊/群和有效本机应用指令走 Rust。混合群和助手发送由 Node 完成整次唤醒，普通会话列表与创建在 Node 在线时也转给 Node | 在业务事务重查成员区间和会话，提交消息、序号、附件授权、变更与待发记录。相同 ID 复用回执，先挡住旧可见区间，旧响应丢失时另查 receipt。SSE 只携序号。共享端校验整页后提交游标，历史读取或已读失败另行退避。页面撤权后丢弃迟到响应。[分派](../../crates/control-plane/src/worker.rs) · [收发](../../packages/messaging/index.ts) · [历史恢复](../../packages/client-runtime/messages.ts) |
| 工具与审批 | 实例登记执行设备，检查来源会话、能力和本机限制。设备端负责外部网页、MCP 与报价请求。社群值守另持专用凭据。预约审批由社群服务提交，复核真实模型调用、教练资格和服务版本 | 入队持久化 local 或 remote 来源。关闭授权同时使旧来源失效。领取、续约、确认前和回执时复核。旧库中来源无法确认的未完成委派须本人重试。设备工具日志、回执、社群队列与模型账本各自去重。预约已成功的回执可重取。[租约](../../packages/devices/dispatch.ts) · [执行入口](../../packages/device-client/host.ts) · [预约](../../modules/community/appointment-service.ts) |
| 模型费用 | Hono 的业务主体与渠道策略决定付款方。Pi 调用前由实例在立即事务中检查目录、额度和旧逻辑调用。直连、模拟、可选 New API 各自保留定价与尝试记录 | 外部 HTTP 位于事务外。接受后费用不明时保留预留，核销与正式投递分开。重试沿原请求链查账。只对同进程已停止的模拟流等本次清理，拿到 rejected 后重新验权。授权调整回执不明时另存撤权意图，旧授额重放不能恢复权限。[计量](../../packages/model-gateway/meter.ts) · [恢复](../../packages/agent/model-recovery.ts) · [账户](../../packages/model-gateway/accounts.ts) |
| 保存应用 | Web、桌面与移动 WebView 共用试用和发布逻辑，按站点、实例和用户分区。试用记录留在本机。共享空间与个人同步分别授权。个人同步的版本、使用和开发记录分开提交 | 首次保存沿用同版试用数据。旧页数据访问及插件审批核验版本和安装代次。改版初始化须保留原有对象记录。家庭清单按成员代次、版本和请求编号核验，写状态、回执、账号变更与待发通知。冲突拉取后合并或要求本人决定。[存储](../../packages/light-apps/projects/store.ts) · [同步](../../packages/light-apps/projects/sync-routes.ts) · [协作](../../crates/control-plane/src/spaces.rs) |

## 所有权与退役顺序

Hono CLI 用 mock 和两个产品配置分别导出路由，社群 148 项、空白 109 项，含通配入口。按方法与路径逐项核对 Axum mount、standby、worker 判定和 Hono 回切，另有 Web 静态资源、语音及网关依配置启用。CSV 中的源码列相对于 `crates/control-plane/src`。分类来自代码审查，动态验证覆盖契约与负载用例。[路由归属表](routes.csv)

1. `--instance` 优先匹配 [server.rs](../../crates/control-plane/src/server.rs) 的认证、注册、同步、SSE、消息回执、空间和本地附件路由。其余由 [worker.rs](../../crates/control-plane/src/worker.rs) 与 [compat.rs](../../crates/control-plane/src/compat.rs) 决定转发。S3 由 Node 读写，默认模式的附件回收也由它执行。Node 退出期间 Rust 接手有限的会话入口，其他能力可能返回 404 或 503，重启按 1 至 30 秒退避。已开始的写入不会自动交给另一套处理器重放。`--serve` 单独打开初始化过的库，启用本地附件维护。
2. `VALUE_BRAND_SPACE_WRITER=hono` 使镜像直接进入 Node。开发 Hono 可单独用 `--space-writer` 管道执行清单写入。私有 Node 禁止接手已交给公网 Rust 的空间写入。CLI 的 `src/index.ts` 使用独立开发库、关闭后台工作器，需另跑 Linux 实例才能验证真正停机和计量。两种通知通道共用持久游标。保留兼容模式至旧客户端覆盖升级、长连接恢复、同一备份回切和最低版本都已验证。
3. 当前 Node 常驻负责初始化、静态资源、模型、账号策略、任务恢复、附件回收和旧通道分发。进程采样还看到了 esbuild。零连接时 Rust 共享采样器已停止，Node 待发队列仍以 250 ms 检查，个人调度约每秒检查，安装 Compose 每 5 秒、源码 Compose 每 15 秒启动一次健康探针。先把 Web 与初始化从助手执行中抽离，再把调度移交给具备排他租约的单一宿主，最后验证 Pi 按需启动。直接关停 Node 会影响新开网页、混合群、授权和待核对费用恢复。
4. 实例身份、消息回放和应用审批是维护成本最高的路径。一次账号保护改动横跨两种语言和三个位置（Rust 会话层、Hono 认证、消息正文后的事务）。一次游标校验覆盖三个平台入口（TS、Kotlin、Swift），本轮把提交前的最终约束放在共享 TS，原生仍负责安全存储和代次。一次产品默认名调整涉及 Rust、TS 和两份 JSON，改为两个实现读取同一构建配置。用户选择、密钥和平台权限属于宿主，去重、版本顺序与账户语义应继续共享行为样例。

## 移动端与原生边界

普通发行构建主要由 Capacitor WebView 承载。`pnpm native:android` 和 `pnpm native:ios` 开启 `VITE_NATIVE_CHAT=1`。预览中的聊天列表、编辑器、导航、清单和部分花园控件使用 Compose 或 SwiftUI/UIKit。共享层仍管理登录流程、对话提交、应用制作、工具协议与完整页面接续。Android 的安全存储与 iOS Keychain 保存凭据，两端 SQLite 保存带代次的部分草稿和同步游标。多文件工程使用隔离框架，家庭编辑器仍为共享 React。完整迁移须覆盖旧数据、恢复和原生语义对照。[双端计划](../native-mobile-plan.md) · [应用协议](../adr/0020-app-contract-and-renderers.md)

Android 的可选 Linux 包只在 ARM64 调试配置下启用，验证过资源打包和 JVM 行为，真实执行依赖设备。iOS iSH 仍为构建实验。Android 17 发行包局域网授权、iOS 使用系统时间和磁盘相关的隐私清单、APNs、证书、系统键盘和读屏仍需平台验收。Linux 的 Swift 测试使用模拟 Keychain，SQLite 用系统动态库与本机 Cargo 缓存头文件。

## 品牌与安装身份

| 类别 | 处理 | 验收与保留理由 |
| --- | --- | --- |
| 用户可见 | 产品 Fioly、字标 fioly、默认助手 Fio。空白产品继承自己的名称。应用制作指令、预览标题移除绑定 Fioly 的文字。部署错误前缀改为 Fioly | 空白 `/api/profile` 从 Vivian 改为 Value Brand，Rust 独立服务和 Hono 均验证。Web、桌面及 APK 校验实际产物。旧会话中用户输入和已发消息保持原文 |
| 旧档案 | `customized` 指定用户明确选择。旧版无标记时通过历史默认值判断，保留自定名和社群覆盖 | 老用户曾主动命名 Vivian 且没有标记时，数据本身无法区分默认与手填。需迁移决策，避免批量替换。[历史读取](../../packages/personal/store.ts) |
| 稳定身份 | `VALUE_BRAND_PRODUCT=vivian`、Vivian 数据目录与发行附件前缀、`com.valuebrand.desktop`、`com.valuebrand.app`、Keychain、Keystore、日历旧标记、旧存储键、原生插件名 | 对照 v0.6.2 与更新配置。保留用户数据、签名线和断点回查。默认域名 `vivian.nayoukeji.site`、更新仓库及 `deploy/vivian.sh` 是现有连接入口。地址和文件名仍可被用户看见，替换须先准备兼容重定向和证书。[配置](../../products/vivian.json) |
| 模板、工程与历史 | Value Brand、空白 `com.valuebrand.blank.*`、`Vivian.xcodeproj`、历史样例、测试夹具和早期 ADR | 空白产品无预设服务和更新源，派生发行需填独立仓库。固定 iOS 身份拒绝导入其他产品。正式启用独立 iOS 派生包要单独配置标识与签名 |
| 正式升级 | v0.6.2 版本码 602999，v0.7.0 已是 Fioly，当前构建仍为 700999。iOS 的版本与构建号仍为 0.7.0 (2) | 续用身份证据包括代码、包内标记、旧服务器带数据升级及原有会话回切。设备上的旧凭据、日历、附件与离线数据覆盖升级待测。正式更新需要更大的版本号及同身份签名，须经发布流程决定 |

本轮已在[专用模拟器](delivery.md#android-模拟器和客户端)验证旧版登录、手填助手名、草稿和通知权限的覆盖升级与调试回退。正式验收还需在专用设备保留旧版账号、待发草稿、本机账本、附件与日历回执。用相同安装身份的更高版本签名包覆盖后核对旧会话、退出重登、换号和更换实例，再回退到对应备份并核对原账号分区。预览后缀 `.nativepreview` 是独立安装，适合验证预览，无法证明正式包覆盖行为。
