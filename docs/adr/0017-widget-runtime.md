# 轻应用使用独立脚本虚拟机和宿主控件

**状态：已取代（Superseded，仅保留存量轻应用读取与运行兼容）。** 本决策已由 [ADR 0020 · Web-first 应用平台与统一扩展包契约](0020-app-contract-and-renderers.md) 取代。

## 原决策摘要

第二批轻应用采用客户端 Worker 内的 QuickJS WASM 虚拟机配合 parse5 提取受限 HTML 与单个内联脚本，由宿主校验允许的标签、字段与样式后映射为宿主控件，以统一三端的权限检查、运行时限和离线行为。[平台调研](../mobile-app-research.md) · [旧运行契约](../../packages/light-apps/widgets/protocol.ts)

## 取代原因与兼容边界

受限 HTML 标签子集与同步 `update(state, event)` 事件模型限制了交互表现力（例如实时计时、复杂图表、多视图与现代 Web 生态组件），并迫使项目在各端维护一套自定义渲染方言。收敛后的 Web-first 应用平台（L1 默认零构建 HTML/CSS/JS + L2 按需 React/TSX 静态包）运行在强隔离的不透明来源沙箱 `iframe`（Web/桌面）与无 Capacitor 桥的独立原生 WebView（Android/iOS）中，通过 `app.*` SDK 与宿主通信，在保持同等安全边界的同时提供完整标准 Web 表达能力。

- **仅保留历史兼容**：既有已保存的 QuickJS 轻应用继续支持读取、离线查看、数据导出与受限运行兼容，不破坏升级用户的已有应用。
- **不再作为默认路径**：新生成的应用与扩展包默认走 Web-first 运行时，不再扩充新的受限标签或宿主渲染方言。
