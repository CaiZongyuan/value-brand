# Web、Electron 与 Android 共享界面的可行性验证

2026-12-28 在 Windows 上用同一份 Vite 产物验证了聊天输入框和发送按钮。Chrome、Windows Electron 和 Android 模拟器都能通过 UI SDK 找到两个控件、输入中文、点击发送并看到本地回显。临时工程与模拟器已清理，以下记录适用于技术选型。

## 验证范围

使用 React 19.3.1、UI SDK 0.1.0-beta.26、Tailwind CSS 4、Vite 8.4.6。输入框直接使用 UI SDK Textarea，按钮使用 shadcn 的 UI SDK Nova 组件。UI SDK 的代理接口仅供本次组件测试使用。[按钮来源](https://ui.shadcn.com/r/styles/ui-sdk-nova/button.json)

| 检查 | 命令或入口 | 结果与退出码 |
| --- | --- | --- |
| 安装与类型检查 | `npm install`、`tsc --noEmit -p tsconfig.json`、`vite build` | 各 0 |
| Web | `node check.mjs web` | 0，测试输入、焦点切换、空格发送和窄屏布局 |
| Electron 45.7.0 | `electron desktop.cjs` | 0，沙箱窗口加载同一份构建产物并完成输入与发送 |
| Capacitor 9.2.1 | `cap add android`、`cap sync android` | 各 0 |
| Gradle 9.8.2 | `gradle -p android :app:assembleDebug` | 0，生成调试 APK |
| Android 16 | `avdmanager create avd`、`adb install -t`、`adb shell am start -W` | 各 0，模拟器显示软键盘，点按发送后可见回显 |
| Android WebView 133 | `node check.mjs android` | 0，在模拟器中验证输入、发送、清空和回显 |
| Hono 5.0.6 | `node role-test.mjs` | 0，以模拟身份执行 7 项请求检查，覆盖匿名请求、配置权限和跨账号读取私人数据 |

初次 Electron 和 Android 自动化测试分别因继承 Node 运行模式、WebView 不支持浏览器下载设置而退出 1。清除测试进程的 `ELECTRON_RUN_AS_NODE` 并用 `noDefaults` 连接 WebView 后通过。初次 Web 测试的静态资源匹配遗漏了文件名中的下划线，修正后复测了样式。Android 的 UI Automator 对静态回显断言退出 1，随后用模拟器画面和 WebView 内部断言核实了回显。

这次早期验证覆盖控件、打包和模拟授权。正式实现的登录、Pi 流式对话、系统日历和跨端接续见 [M1.5 集成验收](development-plan.md#验收记录)。

## 参考实现

- T3 Code 的 Web 与 Electron 使用同一个应用入口，按宿主加载认证界面。手机端采用 Expo 和 React Native，与 Web 共享客户端运行库。[Web 入口](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/apps/web/src/main.tsx#L26) · [移动端依赖](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/apps/mobile/package.json#L73)
- Lody 的 Electron 与 Capacitor 入口共用组件库和路由，设备端单独适配键盘、返回手势和推送。仓库另有独立原生手机端，完整云后端由官方托管。[Electron](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/apps/electron/src/renderer/src/main.tsx#L17) · [Capacitor](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/apps/mobile-capacitor/src/main.tsx#L6) · [原生客户端](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/apps/mobile/README.md#L55)
