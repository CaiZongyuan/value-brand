# Fioly iOS 验证版

在仓库根目录使用 Node 24.18+、pnpm 11.22、带 Swift 6 工具链的 Xcode 和 iOS 17.4+。Xcode 直接从仓库的 `node_modules/@capacitor/ios` 加载锁定的 Swift 包。最低系统版本覆盖登录页使用的 `AbortSignal.any` 和日历完整访问 API。

~~~sh
pnpm install --frozen-lockfile
pnpm build
node apps/mobile/ios.mjs
pnpm exec vitest run apps/mobile/ios
~~~

`pnpm build` 前可以设置 `VITE_SERVER_URL` 为实例的 HTTPS 站点，也可在登录页输入。同步脚本默认读取 `apps/web/dist`，可通过 `VALUE_BRAND_WEB_DIST` 指向同一构建的另一个输出目录。更新 Web 后重新同步。同步时会把 Fioly 的 1024 像素原色、深色、灰度着色图标写入 Xcode 的 AppIcon 资源目录。使用 Xcode 16 或更新版本在 iOS 18 及以上切换主屏幕外观核对三种效果。生成的 `App/public` 由 Xcode 作为文件夹打包，入口加入 CSP，脚本和样式沿用 Vite 产物。

应用来源为 `app://localhost`，沿用 Hono、Better Auth 和 Centrifugo 现有许可。远端数据走 HTTPS 和 WSS，部署须使用设备信任的证书。系统浏览器打开用户点击的 HTTPS 外链。Keychain 项限制为当前设备解锁时访问。

## 在 Mac 编译和签名

~~~sh
xcodebuild -project apps/mobile/ios/Vivian.xcodeproj -scheme Vivian \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
open apps/mobile/ios/Vivian.xcodeproj
~~~

在 Vivian Target 的 Signing & Capabilities 选择开发团队、可注册的 Bundle Identifier 和自动签名。确认 App ID 和描述文件已启用 HealthKit，选择已配对的 iPhone 后运行 Vivian scheme。默认标识为 `com.valuebrand.app`。模拟器编译、模拟数据与已签名设备的结果分别记录。

## 验收

- 登录并重启，确认同账号恢复。切换账号和实例后点击旧通知，确认只打开当前会话的房间。通知为 Web 运行时发起的本地提醒，只含通用提示及回跳标识。系统挂起应用后的远程送达需要 APNs。
- 试用中英文和三种外观，旋转屏幕，调起和收起中文键盘，检查顶部状态栏、输入框和底部安全区。用系统文件选择器上传图片，保存附件到「文件」并试验取消。
- 在健康面板逐项试验拒绝、部分许可、无样本、撤权和切换账号。只有当前会话主动调用 `VivianHealth.requestAccess()` 后才能读。HealthKit 隐藏读取授权状态，`status()` 和 `requestAccess()` 返回的 `granted` 表示当前能读到至少一项今日数据。返回 false 也可能是当天没有记录。重新启动后再次主动读取。[Apple 授权说明](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)
- `today()` 仅返回可见的 `steps`、`distanceMeters`、`sleepMinutes`。按设备本地午夜至当前时间统计。睡眠只算已睡阶段，跨日裁剪、重叠取并集。可用两条覆盖昨晚 23:30 到今天 01:00、今天 00:30 到 02:00 的测试记录核对结果应为 120 分钟。预览后取消分享，核对服务端没有收到健康摘要。
- 日历卡片在 Web 入口启用 iOS 后，确认授权弹窗期间切换账号或超时会终止写入。新建日历使用 Fioly，升级时复用已有的 Vivian 本机日历。完整访问用于回查操作标记。写入后中断回执，再次核对原记录，确认相同操作只产生一条日程。发生冲突或无法核实时请本人检查。
