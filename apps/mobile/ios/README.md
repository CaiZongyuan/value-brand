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

## 按需启用 APNs

默认构建使用 `App/Vivian.entitlements` 和本地通知。需要远程提醒时，为应用的 App ID 开启 Push Notifications，更新含 HealthKit 和推送权限的描述文件。给签名构建传入 `CODE_SIGN_ENTITLEMENTS=App/VivianPush.entitlements`。`FIOLY_APNS_ENVIRONMENT` 在 Debug 默认取 `development`，在 Release 默认取 `production`，应与签名描述文件的 `aps-environment` 一致。

在实例上将 `FIOLY_APNS_CREDENTIALS` 指向服务端的 JSON 凭据文件，字段为 `teamId`、`keyId`、`topic`、`privateKey` 和布尔值 `sandbox`。`topic` 填实际 Bundle Identifier，`privateKey` 使用 APNs 签名密钥的 PEM 文本。开发环境使用 `sandbox=true`，生产环境使用 `false`。实例启动后检查 `/api/server-info` 的 `capabilities.mobilePush` 包含 `ios`。用户登录并同意通知后，客户端取得令牌并向当前实例登记。登记成功前沿用本地提醒。

在 Mac 运行 `pnpm exec vitest run apps/mobile/ios` 会编译 Swift 的聊天、会话与推送逻辑测试。以 `VITE_NATIVE_CHAT=1` 构建并同步资源后，核对私聊和群聊发言者、底栏未读、键盘避让、返回消息列表、复制代码与复制原文。

## 验收

- 登录并重启，确认同账号恢复。分别点击冷启动和运行中收到的提醒，核对当前会话的房间定位。换号后点击旧通知应留在新账号界面。签名设备另测 APNs 首次授权、拒绝、系统设置撤权与再次开启、令牌轮换、后台送达以及本地提醒去重。
- 试用中英文和三种外观，旋转屏幕，调起和收起中文键盘，检查顶部状态栏、输入框和底部安全区。用系统文件选择器上传图片，保存附件到「文件」并试验取消。
- 在健康面板逐项试验拒绝、部分许可、无样本、撤权和切换账号。只有当前会话主动调用 `VivianHealth.requestAccess()` 后才能读。HealthKit 隐藏读取授权状态，`status()` 和 `requestAccess()` 返回的 `granted` 表示当前能读到至少一项今日数据。返回 false 也可能是当天没有记录。重新启动后再次主动读取。[Apple 授权说明](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)
- `today()` 仅返回可见的 `steps`、`distanceMeters`、`sleepMinutes`。按设备本地午夜至当前时间统计。睡眠只算已睡阶段，跨日裁剪、重叠取并集。可用两条覆盖昨晚 23:30 到今天 01:00、今天 00:30 到 02:00 的测试记录核对结果应为 120 分钟。预览后取消分享，核对服务端没有收到健康摘要。
- 日历卡片在 Web 入口启用 iOS 后，确认授权弹窗期间切换账号或超时会终止写入。新建日历使用 Fioly，升级时复用已有的 Vivian 本机日历。完整访问用于回查操作标记。写入后中断回执，再次核对原记录，确认相同操作只产生一条日程。发生冲突或无法核实时请本人检查。
