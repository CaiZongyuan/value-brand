# M3 混合执行与客户端发版计划

基线 `356dd52`。产品由 [P3、P8、P9](PRODUCT.md) 定义，部署和恢复见 [技术架构](ARCHITECHTURE.md)。PM 负责共享接口、根依赖、应用装配与复验。工作树按[既有约定](development-plan.md)隔离，各分支独立使用数据库、端口和构建目录。

## 交付顺序

| 批次 | 范围与责任 | 验收门槛 |
| --- | --- | --- |
| 0 冻结基线 | PM 核对 Pi 1.12、设备会话、计量接口与发版来源，定义设备及更新契约 | 旧消息和旧客户端缺省走 Server。默认模式不启动端侧 Worker |
| 1 端侧试验 | 运行时分支先验证 Worker 中开 IndexedDB、执行 Pi Durable、回填一个原生工具结果。PM 用 Android 36 模拟器加载相同构建 | 观测执行端、真实工具名与最终结果。Worker 中断可重新进入，关闭释放资源。失败时保留明确错误和 Server 选项 |
| 2 设备调度 | 消息与调度分支维护持久目标、设备会话、租约、心跳、停止、回收与接管。模型分支提供逐轮推理、调用核对与恢复日志 | 同一任务一个写入者，提供方密钥只在服务端。重复请求、停机、过期凭据、并发与额度拒绝有回归 |
| 3 原生能力 | Android 和 iOS 提供忙闲查询与既有健康授权，Electron Utility Process 使用独立 SQLite 和用户选择的目录 | 用户可预览、拒绝、撤销。读取范围、长度、文件类型受限。后台、路径越界、撤权与换号时中止 |
| 4 客户端 | 共享审批与设备备注组件，PM 串联注册、调度、前后台事件、私聊选路与多端状态 | 320px 交互、中英文和深色，真实模型联网回路；手机委派电脑、设备退场后安全接管，群聊和定时回归 |
| 5 发版 | 独立分支并行建设 SemVer 校验、桌面与 Android 构建矩阵、GitHub Releases 和客户端更新器 | 候选版与正式版隔离。先检查构建与自动更新元数据，完整产物通过后发布。人工触发可单独演练 |
| 6 合并交付 | PM 复验 Hono、Vitest、真实 GLM、模拟器、桌面、更新流程与性能，按实测补完本表 | 记录提交、可运行产物、首屏增量、冷启动、首字、RSS、CPU、电池观测条件和未验证项 |

## 关键路径

1. 正常私聊进入原消息事务。对已选择设备的请求，同时锁定目标 ID 与接管偏好。目标在线且具备授权后才可领任务。群聊和业务操作按原权限路由。
2. 每次登录的设备以服务端会话注册并更新存在状态。服务端只接受绑定会话和有效租约提交的步骤。调度循环使用稳定 runId、模型轮号和调用 ID；重复步骤读取已记录结果。用户停止、旧租约失效、退出或撤权后拒绝迟到信息。
3. 设备运行 Pi Harness，模型提供器通过父线程转发受限 RPC。服务端用原始消息及允许的上下文重建各轮请求，校验模型、工具与预算。设备工具仅在前台按需唤起；数据预览和用户选择留在设备，授权结果才参与推理。服务端负责最终回复投递、公开运行信息及停止状态。
4. 普通任务可显式允许 Server 接续。接管等待在途步骤完成并使用原日志。对缺少设备数据、执行结果未知或计量未决的步骤，保持待核对或明确失败。日历使用原有确认及幂等回执。
5. 运行时、宠物、模型面板、更新与文件能力分别按需加载。只在启用的设备上保持工作通道，空闲时退避。客户端升级保留实例、账号、草稿和本机备注。

## 发版路径

对照 [T3 Code 的发布工作流](https://github.com/pingdotgg/t3code/blob/b663429d/.github/workflows/release.yml)、[桌面构建](https://github.com/pingdotgg/t3code/blob/b663429d/.github/workflows/release-desktop.yml) 和 [更新器](https://github.com/pingdotgg/t3code/blob/b663429d/apps/desktop/src/electron/ElectronUpdater.ts)。首批 Windows x64、macOS Intel/Apple Silicon、Linux x64 与 Android APK。根版本决定软件版本，标签匹配 `vX.Y.Z` 或 `vX.Y.Z-beta.N`。发布前检查签名条件；没有证书时演练明确标记测试包。稳定版检查域名、版本、平台、架构、完整性和系统签名。旧版本遇到问题时暂停发布，通过更高版本号发布回退修复。

## 验证记录

### 2026-12-29 集成验证

版本 `0.3.0-beta.1`，应用集成提交 `5bb5705`。Android 模拟器为 API 36，Windows 客户端为 Electron 45.7。使用独立实例、演示账号和 GLM-5.3-Flash Low 验证以下流程。测试实例中的时间与文件名只用于验收。

| 场景 | 结果与边界 |
| --- | --- |
| 手机 Pi 循环 | 实际 Android WebView 内完成 Worker、IndexedDB、设备时钟和多轮工具结果回填。隔离测试的两次临时库均已清理 |
| 混合工具 | 同一次私聊查询设备时区和加入的群组，记录 `device_time` 与 `list_my_groups`，两轮模型调用后回复 |
| 设备私有备注 | Android 创建测试备注，允许本次读取，勾选并确认发送，模型正确返回茶会地点。取消、过期、撤权、迟到结果与不同账号隔离由用例验证 |
| 手机委派电脑 | 两个登录会话，手机指定在线 Windows。测试选择器指向独立目录，桌面 Utility Process 驱动目录与文件两次确认，真实读取 `plan.txt`，原聊天收到展览名称和时间。模型共三轮 |
| 离开前台 | 手机允许接续，首个推理请求发出后回到 Android 主屏。服务端记录 `handoff` 与一次 `web_search`，手机回到前台看到同一条回复。需要原设备的未确认步骤返回缺失提示 |
| 身份、重复与限额 | 404 项 Vitest 含真实 Centrifugo 容器测试。Hono 24 步核心、18 步模型授权和 20 步设备流程。覆盖旧版消息、租约失效、重复完成、跨账号拒绝、重启与已计量轮次保护 |
| Windows 发行构建 | 真正生成 NSIS、blockmap 和 beta 清单，解包后的程序执行 Pi SQLite、真实模型时钟查询和 GitHub 更新检查。尚无公开发行时返回 no-release |
| Android 发行构建 | 24 项 JVM 测试通过，Debug lint 0 错误。模拟器覆盖安装后包内版本码 300001，原登录仍可用。测试签名与正式签名须分别管理 |
| GitHub 发版演练 | [运行 52384830837](https://github.com/CaiZongyuan/value-brand/actions/runs/52384830837) 对 `3b80421` 完成 Windows、Linux、Android、macOS Intel 和 Apple Silicon 五个目标的构建，归并与 16 项 SHA-256 校验通过。发布作业按演练模式跳过 |

### 复验入口

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono --help
pnpm exec hono batch tests/smoke.jsonl --compact
pnpm exec hono batch tests/agent-controls.jsonl --compact
pnpm exec hono batch tests/device-smoke.jsonl --compact
pnpm build
pnpm build:runtime
node --test scripts/release/*.test.mjs
~~~

设备协议冒烟测试使用开发回显。真实模型验证需另启 `pnpm dev:pi` 或配置受支持的供应商。设备前台每 12 秒领取，通知可提前唤醒。每 6 秒续租，租约 20 秒，在线窗口 36 秒。无接管授权时断线后最多等待约 25 秒重新领取，本次派发上限 180 秒。设备主机一轮一个租约，重复步骤使用持久回执。只在服务端启用 QuickJS 代码工具。设备命令通过注册的原生能力执行。

桌面目录允许 UTF-8 TXT、MD、CSV、JSON，单文件至多 64 KiB。目录列表和正文逐次预览，单次分享至多 12 KiB。文件授权随账号退出和宿主关闭清除。健康与日历的真实记录、断电耗电、iOS 真机和正式证书跨版本升级需要对应设备与证书。[性能记录](performance.md) · [发版操作](release.md)
