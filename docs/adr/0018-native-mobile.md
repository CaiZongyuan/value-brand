# 手机采用双端原生宿主与隔离原生 WebView 的明确边界

Android 使用 Kotlin 与 Jetpack Compose，iOS 使用 SwiftUI 与 UIKit，按同一份消息、数据空间、设备协议与故障样例同步演进。两端的界面职责划分采取明确边界：**宿主高频核心体验全部原生实现，用户生成与安装的轻应用统一运行在隔离原生 WebView 中**。[实施计划](../native-mobile-plan.md) · [选型调研](../native-mobile-research.md) · [应用平台决策](0020-app-contract-and-renderers.md)

## 原生宿主与 WebView 边界

- **原生层（Compose / SwiftUI）**：负责宿主壳层与高频交互——主框架与底部导航、聊天对话流（主对话、话题、私聊、群聊、输入法与草稿）、时光花园首页与装扮、听写与实时语音通话、原生任务清单卡片以及工具/能力权限确认卡。
- **隔离原生 WebView（Mini Apps）**：承载 L1 零构建 HTML/CSS/JS 与 L2 React/TSX 静态发布包（`dist/index.html`）。WebView 独立实例化、**不挂载 Capacitor 原生桥**、不注入宿主登录 Cookie 或会话令牌、通过受限本地资源加载器与白名单消息通道向应用暴露 `app.*` SDK（含 `fioly.*` 别名）。离开页面或切到后台时持久化草稿并释放 WebView 实例，维持零空闲开销。[统一生命周期](0026-unified-dataspace-and-runtime-lifecycle.md)

## 考虑过的方案

曾考虑通过 OpenUI 维护四端共享的声明式原生组件目录，将应用界面映射为 Compose 与 SwiftUI 视图。实测表明该方案绑定高版本原生工具链、增加四端组件行为对齐成本，且无法覆盖自由交互与自定义样式需求，因此已正式退役 OpenUI 原生目录，仅保留极简可控的原生任务清单与确认卡契约。存量 QuickJS 轻应用沿用独立脚本兼容路径。[轻应用兼容](0017-widget-runtime.md)

## 迁移与状态一致性

升级旧安装时逐项核对草稿、待发消息、操作回执与本机应用。每个登录会话的同步连接、同一对话的草稿、同一设备的任务领取在任一时刻只保留唯一写入方，切换写入方前须通过旧数据核对与回退演练。[设备恢复](../ARCHITECHTURE.md#a7-持续任务与恢复) · [本机数据边界](0016-local-first-apps.md)
