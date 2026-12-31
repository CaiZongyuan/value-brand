# 连接与认证联调记录

产品范围见[账号和入口](PRODUCT.md#p2-账号和入口)，实现契约见[客户端通信](ARCHITECHTURE.md#a4-客户端通信)。本文保留开发环境配置、已执行的实验及后续区域接入资料。

## 开发阶段用邮箱和密码

Hono 5 挂载 Better Auth，开启 `emailAndPassword`。开发数据初始化时创建三个测试账号，三端共用。

| 开发账号 | 角色 | 主要验证场景 |
| --- | --- | --- |
| `user1@example.test` | 用户 | 个人助手、多端登录、发起群聊 |
| `user2@example.test` | 用户 | 接受邀请、收发消息、验证账号隔离 |
| `admin@example.test` | 管理员 | 个人助手、管理面板、分析业务数据 |

开发密码统一为 `123qwe`。Better Auth 1.7.32 默认最短密码为 8 位，开发实例设 `emailAndPassword.minPasswordLength = 6`。通过 Better Auth 初始化账号，按邮箱跳过已存在的账号。生产配置使用独立的密码策略，测试账号初始化只在开发环境启用。[密码配置源码](https://github.com/better-auth/better-auth/blob/v1.7.32/packages/better-auth/src/context/create-context.ts)

## 实时通信联调

2026-12-31 的家庭协作联调使用内置 SSE。用 `cargo build --locked -p value-brand-control` 构建本机写入进程后，从仓库根目录运行 `pnpm exec tsx tests/compat/family.ts`。该脚本创建临时账号与同一份业务库，依次启动 Hono、Rust 写入模式和回切后的 Hono。通过实际 HTTP 连接检查同源 Cookie 与 Bearer，验证邀请、编辑、重复提交、补拉与移除成员。独立镜像在关闭外部网络时也通过。[跨进程验证](../tests/compat/family.ts) · [集成记录](agent-platform-plan.md#第二批集成记录)

`pnpm exec vitest run packages/auth/events.test.ts packages/client-runtime/sync.test.ts` 覆盖四条连接、会话隔离、单设备退出、断流恢复、慢读者、其他 SQLite 连接提交和旧通道阻塞。生产域名、可信 IP 的反向代理和手机后台唤醒仍需部署验收。

### 旧版 WebSocket 联调

开发机上使用一个 Centrifugo 进程和默认内存引擎。配置 `client.subscribe_to_user_personal_channel.enabled = true`、`personal_channel_namespace = personal`，保留多设备连接。验证用的服务端 API Key 与 JWT 签名密钥分开生成。[内存引擎](https://centrifugal.dev/docs/server/engines) · [服务端订阅](https://centrifugal.dev/docs/server/server_subs)

### 从登录到收到新消息

1. 用两个用户和管理员分别登录，再给第一位用户添加第二个会话。请求各自的连接令牌，并尝试用匿名会话和另一实例的 Cookie 获取令牌。
2. 用官方 SDK 连接四个会话，观察 `publication`。从服务端向第一位用户的个人频道发布测试事件，分别记录四个会话的收件数。[JS SDK](https://github.com/centrifugal/centrifuge-js) · [发布接口](https://centrifugal.dev/docs/server/server_api)
3. 尝试从客户端直接发布和订阅其他账号的频道。重启 Centrifugo，等连接恢复后发布第二个事件，核对事件归属。

### 已验证的部分

2026-12-28 在临时目录使用 Node 24.18、Hono 5.0.6、Better Auth 1.7.32、内存 SQLite、Centrifugo 6.10.6 和 `centrifuge` 5.9.1 做了本机联调。Hono 进程内请求验证了开发密码登录、令牌签发、匿名和跨实例会话拒绝。三个账号共建立四条 Node SDK 连接。目标账号的两个连接都收到事件，其他两个账号收到零条。客户端主动发布和订阅别人的频道都被拒绝。实时服务重启后，客户端自动重连并收到下一条事件。

M1.5 进一步验证了 SQLite 离线补拉、流式回复、成员退出和 Android 模拟器跨端接续。真机前后台切换及正式部署域名仍需单独验证。[集成验收](development-plan.md#验收记录)

## 后续接入参考

Hono 5 挂载 Better Auth 的 `/api/auth/*`，业务接口和实时连接都从同一套会话解析账号。正式开放注册时可以按部署选择手机号、微信或邮箱。首个管理员由部署方初始化，外部身份登录默认只授予用户角色。[Hono 集成](https://better-auth.com/docs/integrations/hono) · [手机号插件](https://better-auth.com/docs/plugins/phone-number)

| 入口 | 建议方案 | 依赖与工作量 |
| --- | --- | --- |
| 手机验证码 | `phoneNumber` 插件，统一存储国际格式手机号。`sendOTP` 适配国内短信供应商。社群邀请与注册资格绑定，先验证邀请再开通。 | 适配量小。真实发送需要短信资质、签名、验证码模板和运营商报备。按号码、IP 和设备限制发送及验证次数。 [短信接入](https://help.aliyun.com/zh/sms/getting-started/get-started-with-sms) |
| Web 微信扫码 | Better Auth 内置 `socialProviders.wechat`，走网站应用 `qrconnect` 与 `snsapi_login`。 | 有现成 Provider，需要微信开放平台网站应用、审核通过的回调域和服务端凭据。 [Better Auth](https://better-auth.com/docs/authentication/wechat) · [微信网站应用](https://developers.weixin.qq.com/doc/oplatform/Website_App/WeChat_Login/Wechat_Login.html) |
| Electron | 走系统浏览器的同一登录页，完成后用应用深链接和短期一次性交换码返回桌面。 | 可复用网站扫码。每个部署需配置可信来源和回跳方式。 [Electron 集成](https://better-auth.com/docs/integrations/electron) |
| 微信内打开的 H5 | 有网页授权能力的服务号配置授权回调域名，适配网页 OAuth。 | 单独适配。只需身份时使用最小授权范围。 [微信网页授权](https://developers.weixin.qq.com/doc/service/guide/h5/auth.html) |
| Android 一键微信登录 | 微信开放平台移动应用 + OpenSDK，由 Capacitor 原生插件接收授权码，Server 完成兑换、账号绑定和会话签发。 | 需匹配应用包名和签名，验证微信拉起、取消、回跳和发布签名。 [移动应用登录](https://developers.weixin.qq.com/doc/oplatform/Mobile_App/WeChat_Login/Development_Guide.html) · [Android 接入](https://developers.weixin.qq.com/doc/oplatform/Mobile_App/Access_Guide/Android.html) |

### 绑定和独立部署

- 以平台账号 ID 为准。手机号和微信身份都绑定到该账号。手机号插件需要占位邮箱时生成独立随机别名，避免把手机号写入邮箱。启用微信前先验证同账号主动绑定和解绑流程。
- 识别微信身份时保留应用来源。OpenID 按 AppID 区分，同一微信开放平台主体下拿到 UnionID 才能可靠地做跨应用关联。身份已绑定其他账号时要求核实归属，禁止按昵称或占位邮箱自动合并。[UnionID 说明](https://developers.weixin.qq.com/doc/oplatform/Website_App/WeChat_Login/Authorized_Interface_Calling_UnionID.html) · [账号绑定](https://www.better-auth.com/docs/concepts/users-accounts)
- 每个独立部署配置自己的外部域名、回调地址和登录提供方，客户端按 Server 公布的能力展示入口。移动端原生微信身份与已注册的 AppID、包名和签名关联。自建 Server 默认可走手机或邮箱，启用微信须配置匹配的应用。通用安装包连接到不同实例时，实例间的登录会话相互独立。
- Web 使用安全的 HttpOnly 会话 Cookie。桌面与手机通过受信任的宿主集成保护本机会话，长期凭据留在系统安全存储。认证回跳校验发起实例和请求状态，二维码、URL 和日志中均不放长期令牌。

### 早期手机号与微信验证

2026-12-28 用 Hono 5.0.6、Better Auth 1.7.32 和内存 SQLite 做了临时进程内验证。模拟短信投递后，验证码注册、同一号码两个会话、不同号码独立账号、单设备退出和匿名访问拒绝均通过。微信网站 Provider 生成了指向官方扫码入口的授权 URL。该版本内置支持范围为 `WebsiteApp`。[Provider 源码](https://github.com/better-auth/better-auth/blob/v1.7.32/packages/core/src/social-providers/wechat.ts)

正式接入仍需在真实域名上验证运营商送达、微信回调、手机号与各微信端身份绑定、Electron 和 Android 回跳、境内网络切换及推送到达。测试期间未发送真实短信或使用真实微信凭据。

### 部署扩展

首期先验证单地址直连。正式上线时按部署资源与渠道安排备案和系统推送。遇到私有主机需要从公网访问时，再考虑反向隧道、设备发现与扫码配对。[大陆云资源备案说明](https://help.aliyun.com/zh/icp-filing/basic-icp-service/product-overview/what-is-an-icp-filing)

- T3 Code 需要从外面连回运行 Agent 的主机。它可以使用 LAN、Tailscale、SSH 和直接配对，T3 Connect 另用云端发现与 Cloudflare Tunnel 提供托管接入。[远程连接](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/docs/user/remote-access.md) · [托管隧道](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/docs/internals/06_t3-connect.md)
- Lody 的公开客户端用工作区和机器身份路由消息，Loro Streams 支持 WebSocket 与 HTTP。加密工作区还可选择 iroh 直连或中继。公开源码能确认客户端路径，线上中继部署和覆盖率待实际验证。[Streams 通信](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/apps/cli/src/platform/README.md) · [iroh 路由](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/specs/e2ee-foundations.zh.md#L370)
