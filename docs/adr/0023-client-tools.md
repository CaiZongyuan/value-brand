# 助手与应用的工具由客户端执行

沿用 OpenMinis 在设备上处理工具调用和系统授权的做法。客户端根据本机能力运行工具循环、插件和脚本，服务实例负责身份、模型准入与计量、共享业务、排期和投递。这样用户能直接核对哪台设备会读取文件、连接外部服务或写入日历，也能让多人共用一个轻量实例。[设备执行](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/src/android/app/src/main/java/com/openminis/app/ui/chat/ChatViewModel.kt#L15537-L15587) · [执行位置](../PRODUCT.md#m3-执行位置)

## 取舍

原有混合执行允许设备驱动循环、服务器代跑部分工具，手机离线后仍可由服务器查价。改为客户端执行后，用户可以指定另一台在线设备继续工作，缺少获准设备时任务等待或到期。手机后台唤醒受系统限制，恢复时按原执行和操作回执核对进度。[原有分派](../../packages/agent/device.ts) · [iOS 定时恢复](https://github.com/OpenMinis/OpenMinis/blob/91901db77349579890c2449d607a19e93caf5274/src/ios/Agent/Jobs/ScheduledJobRunner.swift#L6-L16)

客户端可以请求外部服务，也可以向实例提交业务操作。前者由客户端管理连接和工具权限，后者由实例在提交时核验主体、版本和业务约束。例如客户端选择投票选项，服务实例核验资格和截止时间，记录唯一选票。[控制面](0019-axum-control-plane.md) · [模型接入](0022-model-channels-and-settlement.md)

## 手机运行环境

手机默认使用原生能力和按需启动的轻量脚本沙箱。Python、Shell 和包管理需要额外的运行环境、存储和平台验证，因此把 Linux 作为用户主动启用的设备能力。它与日常应用分别管理生命周期，授权沿用同一套设备检查。[脚本沙箱](0006-sandboxed-agent-skills.md) · [设备验证](../agent-platform-plan.md#手机上的可选-linux-环境)
