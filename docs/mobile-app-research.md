# 手机轻应用的运行与离线边界

## 静态证据

**受信主页内的沙箱 iframe 无法保证 Android 原生桥隔离。** 本项目使用 Capacitor 9.2.1。其插件桥按来源注册监听器，只处理主帧消息。启用旧桥、缺少监听能力或注册失败时改用 `addJavascriptInterface`。Android 向所有帧注入对象，宿主无法辨别调用帧来源。[版本](../package.json#L31) · [插件桥](https://github.com/ionic-team/capacitor/blob/d38050b68fda01ee418dbb4d31435307d3d3d98e/android/capacitor/src/main/java/com/getcapacitor/MessageHandler.java#L25-L55) · [Android 原生桥](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges)

主页已注册日历、健康等插件。默认开启的屏幕布局适配功能安装成功后，通过独立接口向各帧提供只读布局信息。[宿主](../apps/mobile/android/app/src/main/java/com/valuebrand/app/MainActivity.kt#L17-L24) · [默认配置](https://github.com/ionic-team/capacitor/blob/d38050b68fda01ee418dbb4d31435307d3d3d98e/android/capacitor/src/main/java/com/getcapacitor/CapConfig.java#L473-L480) · [安装条件](https://github.com/ionic-team/capacitor/blob/d38050b68fda01ee418dbb4d31435307d3d3d98e/android/capacitor/src/main/java/com/getcapacitor/Bridge.java#L1021-L1032) · [只读接口](https://github.com/ionic-team/capacitor/blob/d38050b68fda01ee418dbb4d31435307d3d3d98e/android/capacitor/src/main/java/com/getcapacitor/DisplayFeatures.java#L30-L43)

Pi Roam 为 HTML Widget 保留整页版本，沙箱为页面分配不透明来源。父页确认消息来自当前子帧后再解析。其安全策略允许加载 HTTPS 脚本和发起网络请求，跨版本共享的 JSON 状态保存在服务端。[版本与状态](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam/plugins/html-widgets/README.md#L10-L17) · [消息校验](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam/plugins/html-widgets/widget-frame.tsx#L242-L249) · [安全策略](https://github.com/earendil-works/pi/blob/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam/plugins/html-widgets/frame.ts#L153-L173)

## 建议的运行方式

Android 另建无 Capacitor 桥的 WebView，按身份和轻应用隔离 Cookie 与网站存储。仅向指定来源的受信主帧开放状态读写，主帧核对发送窗口、操作和参数。缺少分区或监听能力时关闭通道。[数据分区](https://developer.android.com/reference/androidx/webkit/Profile) · [消息监听](https://developer.android.com/develop/ui/views/layout/webapps/native-api-access-jsbridge#add-web-message-listener) · [参数校验](https://developer.android.com/develop/ui/views/layout/webapps/native-api-access-jsbridge#security-recommendations)

Electron 可用独立内存会话，启用沙箱和上下文隔离，关闭 Node 集成，省去宿主预加载脚本。[窗口配置](https://github.com/electron/electron/blob/v45.7.0/docs/api/structures/web-preferences.md#L4-L39) · [隔离建议](https://github.com/electron/electron/blob/v45.7.0/docs/tutorial/security.md#L219-L235)

WKWebView 的消息处理器对指定脚本环境中的所有帧可见，Capacitor 另行核对主帧和来源。建议使用独立消息控制器和内存数据存储。[WebKit](https://github.com/WebKit/WebKit/blob/c31a1d0a8671eff3023cf2610b3599b59117e286/Source/WebKit/UIProcess/API/Cocoa/WKUserContentController.h#L60-L78) · [主帧校验](https://github.com/ionic-team/capacitor/blob/d38050b68fda01ee418dbb4d31435307d3d3d98e/ios/Sources/Capacitor/WebViewDelegationHandler.swift#L194-L200) · [网站数据](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/nonpersistent%28%29)

## 离线边界

优先保存自包含的单页 HTML。选用 TSX 时，手机可用预置的 esbuild WASM 转译，复杂依赖交给服务端打包。产物沿用同一沙箱。[TSX](https://esbuild.github.io/content-types/#typescript) · [浏览器编译](https://esbuild.github.io/api/#browser) · [打包](https://esbuild.github.io/api/#bundle)

Android 加载本地资源失败时可能回退到网络。建议只放行包内资源，缺失即报错。[资源回退](https://developer.android.com/develop/ui/views/layout/webapps/load-local-content#mix-content)

本机应用按身份将程序包与状态分开写入手机私有持久目录，断网可重开并编辑数据。模型凭据留在宿主。远程模型、服务端构建和同步依赖网络，实例受保护数据须在线复核权限。[持久目录](https://developer.android.com/training/data-storage/app-specific#internal) · [数据归属](ARCHITECHTURE.md#a2-模块分工) · [同步](ARCHITECHTURE.md#a4-客户端通信)

现有实例启动会先请求服务信息与当前账号，个人模式的聊天记录键包含模型配置。设备执行会把模型轮次和工具结果写入实例日志。实现本机默认需要独立的离线入口与持久化分区，并在模型内容进入实例日志前分流。[启动恢复](../apps/web/main.tsx#L55) · [个人历史](../packages/client-runtime/personal.ts#L45) · [设备执行记录](../packages/agent/device-journal.ts#L43)

## Android 本机实验

2026-12-31，以 `1c01332` 为项目基线。独立 Android Instrumentation 测试包使用系统 WebView，未声明联网权限。页面和编译器从 APK 载入，测试没有接入 Vivian、Capacitor、模型或外部服务。环境为 Android 16 x86_64 模拟器、WebView 133.0.6943.137、React 19.3.1 和 esbuild-wasm 0.28.2。OnePlus PHK110 停在系统安装确认，已撤回安装。iOS 实测需要 macOS 与 Xcode。

四组测试各启动两次独立进程。宿主页将 392 B 的计数器 HTML 和初始值写入 IndexedDB，在仅允许脚本的沙箱 iframe 里执行。第一次收到 1，重启后从 1 继续到 2，四组均通过。子帧不能直接读取父页的本地存储。故意引入的脚本错误和错误 TSX 均可捕获。

| 阶段 | 中位耗时 | 八次范围 |
| --- | ---: | ---: |
| 创建 WebView 至首次收到计数器消息，含本地存取 | 259 ms | 212–415 ms |
| 在已打开的宿主中再次载入计数器 | 6.1 ms | 5.5–19.0 ms |
| 加载编译器并初始化 Worker，加首次转译 527 B TSX | 507.7 ms | 454.6–771.1 ms |
| 热转译 527 B TSX，8 条记录 | 10.9 ms | 5.3–14.6 ms |
| 热转译 21,805 B TSX，400 条记录 | 36.3 ms | 28.0–51.1 ms |

每进程重复载入或热转译九次，先取进程内中位数，再对八个结果汇总。首次转译包含编译器初始化和首次调用的耗时之和。两个样本都核对了 React 生成的条目数及末项金额。计时止于消息回传或转译返回，屏幕绘制、类型检查和依赖安装另计。WASM 文件为 13,978,850 B，gzip 级别 9 后为 3,754,952 B。只打开已构建应用时可以省去编译器。[浏览器接口](https://esbuild.github.io/api/#browser) · [转译接口](https://esbuild.github.io/api/#transform)

## 服务端构建参考

Windows x64、i7-12700H、Node 24.18.0 上，用 esbuild 和 esbuild-wasm 0.28.2 对同一旅行收藏夹执行 `build()`。React 外置，目标为 ES2022，启用压缩。每组启动七个独立 Node 进程，首次计入模块加载和一次构建，随后每进程连续构建 11 次。数字为各组中位数。这里使用完整打包接口，和 Android 的单文件转译分开解读。

| TSX 样本 | 原生首次 | 原生热构建 | WASM 首次 | WASM 热构建 |
| --- | ---: | ---: | ---: | ---: |
| 955 B，地点筛选与收藏 | 19.4 ms | 1.3 ms | 258.4 ms | 9.0 ms |
| 93,706 B，追加 256 个路线组件 | 29.6 ms | 8.6 ms | 329.3 ms | 54.1 ms |

两种编译器对同一输入生成的 JavaScript 逐字节一致。校验覆盖渲染、地点筛选、空结果、增删收藏和语法错误定位。该实验只覆盖本机编译，尚待测量部署环境中的排队、上传和产物分发。[打包接口](https://esbuild.github.io/api/#build)

## 手机驱动服务端工具

在基线独立工作树和主工作区（HEAD 为 `3ab4c50`）各复验一次。Hono 设备流程 20 步、四个 Vitest 文件的 87 项用例、16 个临时探针场景全部符合预期。探针使用真实 Hono、鉴权、Pi 循环、SQLite、设备租约和消息补拉，模拟模型回复、手机可见性事件和构建工具。设备循环使用内存存储。执行过本机时间查询和服务端文档生成，构建队列与 Android 后台冻结仍需联调。[设备流程](../tests/device-smoke.jsonl) · [执行循环](../packages/device-runtime/core.ts#L93) · [服务端工具](../packages/agent/device.ts#L134)

- 提交中退到后台，开启接续时服务端完成，关闭接续后及时返回时手机重新领取。两种情况都只提交一次，旧租约回传返回 409。未确认的本机备注不会随交接发出。[设备调度](../packages/devices/dispatch.ts#L89)
- 关闭接续并一直停留在后台时，服务端已保存提交回执，约 25 秒后聊天执行仍会超时。两次复验分别为 25.198 秒和 25.162 秒。构建结果需要能按独立编号查询。[等待窗口](../packages/devices/dispatch.ts#L7) · [接续默认值](../packages/device-client/index.tsx#L202)
- 工具参数序列化后 32,768 B 成功，多一字节返回 422。输出 24,000 B 成功，多一字节记录工具失败。现有文档工具拒绝 HTML 和 TSX，附件接口返回 415。应按版本传递源码引用和局部修改，单独定义预览入口，过滤运行明细中的源码和临时凭据。[工具限额](../packages/agent/tools.ts#L12) · [现有文档工具](../packages/files/index.ts#L121) · [运行明细](../packages/agent/round-content.ts#L10)

## 轻量托管实验

2026-12-31，项目基线 3ab4c50，Windows x64、i7-12700H、Node 24.18.0、SQLite 3.53.1。用独立进程做五组空库和千份清单的配对测试，交替启动顺序。测试库使用 WAL、FULL 同步、1 MiB 页缓存和项目现有的通知记录逻辑。每份清单包含独立压缩的微型 HTML、20 条记录、3 个成员和 1 条未来计划。全部压缩 HTML 合计 282,858 B。启动仅按到期索引取最早一条，设置一个唤醒点。[实例数据库](../apps/server/application.ts#L27) · [变更与通知](../packages/auth/sync.ts#L8)

| 指标 | 五组结果的中位数 |
| --- | ---: |
| 千份清单相对空库的持久文件增量 | 1.39 MiB |
| 千份清单所在主库，写入前 / 写入后 | 1.43 / 1.69 MiB |
| 连续写入时主库、WAL 和共享内存文件合计采样峰值 | 5.71 MiB |
| 空库 / 千份清单的空闲进程 RSS | 74.25 / 74.18 MiB |
| 每组配对 RSS 差值的中位数 | 约 +0.26 MiB |
| 单次勾选平均进程 CPU 时间 | 0.188 ms |
| 单次勾选事务耗时 P50 / P95 | 0.50 / 0.75 ms |

每组执行 1,000 笔串行事务，检查成员与版本、去重、更新一项、写回执并通知三名成员。重发 10 次后仍只有 1,000 份操作回执和 3,000 条变更。每 10 笔采一次文件大小，最后做 WAL 检查点。空闲 RSS 配对差值在 −0.59 至 +3.35 MiB 间波动，一秒空闲窗口内测到的 CPU 增量均低于计时分辨率。此精度只适合初筛。验收仍需在完整实例测五分钟。

另用项目同版 Pi Code Mode 1.12.0，每组连续执行 12 次四个数求和，等待每个 Worker 退出后再开始下一次。QuickJS 堆限额设为 16 MiB，每 2 ms 采样一次进程 RSS，进程峰值相对开始时增加的中位数为 28.29 MiB，首次执行中位耗时 104.45 ms。该增量包含 Worker 和运行时开销。普通清单操作优先使用内置事务。[沙箱配置](../packages/agent/tools.ts#L69) · [资源预算](ARCHITECHTURE.md#服务器资源预算)

同参数再跑五组，主库和临时文件大小一致。第二轮配对 RSS 差值中位数约 +0.03 MiB，每次勾选平均进程 CPU 时间的中位数为 0.188 ms，事务耗时 P95 中位数为 0.65 ms。脚本探针峰值增量中位数为 30.49 MiB。

这些数字只覆盖合成表、SQLite 本机操作和单独的脚本探针。线上账号会话、HTTP、Centrifugo 投递、附件、备份、模型和构建成本需要另测。作为参考，早期 Linux 部署的 App 与 Centrifugo 容器合计空闲平均工作集约 118 MiB，和这里的 Windows 进程 RSS 口径不同。[历史部署记录](m4-m6-plan.md#后续复验)

## 第二批集成测量

Android 16 模拟器运行独立调试安装包，使用隔离实例和开发模型。在计算器中将第一个数从 12 改为 42，结果从 15 变为 45。创建空间时未选择携带当前数据，空间从 12 开始。将空间里的值改为 129 后，服务端记录版本 2 和结果 132。邀请另一测试账号只读访问。移除到测试服务的端口转发并重启客户端，本机入口仍恢复 42。重新连接后从对话用 /app 创建进度图表，改版为登记表单，再恢复第一版，最终为 v3。工具箱经一次授权返回设备时区。生成使用开发示例，渲染与脚本执行使用实际 WebView、Worker 和 QuickJS。

在同一台 Windows 主机运行两个独立 Hono 实例进程，使用相同的开发账号和后台工作器，一个为空库，另一个在建库阶段预置 1,000 个协作清单和 1,000 条次日唤醒的查价记录。每份清单使用内置渲染器，包含 20 项、3 人。合成查价记录用于检验调度器空闲成本，直接写入测试库，未发起网络查价。预热后每 5 秒记录一次，持续 5 分钟。两组平均 RSS 分别为 125.51 和 125.46 MiB，差异在采样噪声内。相对空库，单核 CPU 使用增加约 0.062 个百分点，SQLite 文件增加 3.29 MiB。

通过已认证的 Hono 进程内接口连续执行 1,000 笔空间编辑，全部成功，模型调用为零。写入期间数据库和临时文件合计峰值约 8.68 MiB，事务耗时 P95 为 1.08 ms。另一次单独计量事务边界的复跑中，每次事务平均进程 CPU 为 0.90 ms。两轮完整请求含认证和序列化的 CPU 时间分别约 1.84 和 1.64 ms。该测量不含公网传输、大型自定义源码、实际在线连接与备份。[资源预算](ARCHITECHTURE.md#服务器资源预算) · [空间接口](../packages/light-apps/spaces.ts)

## 开发话题与真实模型验收

在 Windows 便携版使用隔离的开发账号和 Pi 配置的 GLM-5.3-Flash，从主对话新建咖啡手账。生成时切回应用列表，经最近话题重新打开，已收到 68 个输出字符的进度，第一轮生成了 2,448 个字符。追问「太简单了」后收到 4,969 个字符，预览增加省钱方案对比和明细操作。最初的方案标签没有随杯数变化，历史编辑也读取了错误的事件字段。继续在同一话题提出修正后，单价 18 元、每周 6 杯时显示 108 元，少一杯和每杯降价 3 元两个方案都显示 90 元。实测能把第 1 周记录从 72 元更新为 108 元。视口宽度 320、390 和 1210 像素覆盖了小屏切换、桌面并排布局和日夜外观。此处为 Electron 窗口验证。

旅行账本的第一次生成和修复都未通过校验，保留原需求后可重新发起。再次生成时，交互检查促使模型修复不支持的属性。随后在同一话题输入「太简单了」，检测到操作问题，自动修复后共应用三处精确替换。自动检查覆盖启动、部分输入、按钮和重新打开。业务数值仍需结合实际输入核对。[话题存储](../packages/light-apps/widgets/topics.ts) · [本机交互](../packages/light-apps/widgets/Hub.test.tsx) · [增量编辑](../packages/light-apps/widgets/development.ts) · [模型输出预算和取消](../packages/agent/widget-model.test.ts)

## 网页与 React 工程联调

2026-12-31，集成代码为 `65f05a3`。用独立的本机开发账号从主对话发起 React 工程，GLM-5.3-Flash 生成「专注计划」的入口、组件和样式文件。开发助手编译后在隔离预览中点击专注、撤销并核对文字，发布后写入 25 分钟。第二轮增加休息按钮，预览检查休息与专注分别累计。发布第二版后，专注仍是 25 分钟，点击休息累计 5 分钟。两次恢复旧版分别发布为第三、四版，重新打开第四版时两个值都恢复。

Android 16 模拟器中，网页示例「习惯花园」通过 11 步交互验证，发布后手动记录晨间散步，升级同签名调试包后恢复 1 次签到。React 示例「旅行账本」在设备上编译，12 步操作后预览仍从独立示例数据开始。发布后录入 68.50 元的午餐，结束进程并重新进入个人模式，明细和总额均恢复。Windows 上另存的早餐支出为 32.50 元，重开后能读取。

桌面工程按确认下载 dayjs 1.11.13。关闭客户端并阻止注册表网络请求后，已锁定依赖仍能离线打包，在运行版本中读回先前写入的文件、记录表和状态。通过授权从网页调用本机单位换算插件得到 1 磅等于 16 盎司。预览的服务器计数检查在本机模拟，发布后拒绝一次，随后两次批准依次返回 1 和 2，最后通过管理面板清除了测试数据。独立 Electron 回归验证表单、React 受控输入、Canvas、SVG 和登录态隔离。[开发测试](../packages/light-apps/projects/developer.test.ts) · [编辑和发布](../packages/light-apps/projects/session.test.ts) · [沙箱](../packages/light-apps/projects/frame.electron.cjs) · [按需函数](../tests/project-functions.jsonl)

## 后续真机验证

在 Android 真机继续验证系统日历权限、锁屏恢复、隔离执行和跨端补拉。测量从点击到首屏可操作的时间、峰值内存和耗电，再评估本机 TSX 编译器的分发方式。[验收场景](PRODUCT.md#p9-验收时还要试什么)
