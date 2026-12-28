# 独立 Server 的连接与认证

首期建议用一个稳定的 HTTPS 域名同时承载 Web、认证、API 和实时连接。Web 默认连接当前站点，Electron 和 Android 可使用预设地址、输入地址或扫码。三端主动向 Server 发起连接，个人助手运行在 Server，用户手机与电脑都可以处于家庭路由器或移动网络后面。

## 连接拓扑

| 部署 | 从客户端到 Server 的路径 | 适用条件 |
| --- | --- | --- |
| 中国大陆公网 | 客户端 → 境内域名 443 → Caddy 或 Nginx → Hono 5 | 优先采用。境内云主机提供公网入口，反向代理终止 TLS，转发 HTTP 和 WebSocket 升级请求。 |
| 海外公网 | 客户端 → 当地区域域名 443 → 同一套 Server | 复用相同协议，按区域选择短信、模型和推送服务。 |
| 机构内网 | 机构设备 → 可达的内网域名 → 同一套 Server | 适合内部试点，设备须信任 TLS 证书。需要远程访问时可用机构现有 VPN。 |
| 私有主机需要公网访问 | 客户端 → 运营方控制的公网 HTTPS 入口 → 私有主机主动建立的受认证反向隧道 | 只在主机没有公网入口时引入。可用自管反向隧道服务，用户继续使用同一个域名。 |

按需把特定设备接入私网时可以选 Tailscale。首期公网模式只要求客户端能够访问指定域名。数据库、模型密钥、内部管理端口保留在服务侧。对外提供中国大陆网站和 App 时，按部署资源、服务类型及发行渠道安排相应备案和接入手续。[大陆云资源备案说明](https://help.aliyun.com/zh/icp-filing/basic-icp-service/product-overview/what-is-an-icp-filing)

### 为什么与参考产品的路径不同

- T3 Code 需要从外面连回运行 Agent 的主机。它可以使用 LAN、Tailscale、SSH 和直接配对，T3 Connect 另用云端发现与 Cloudflare Tunnel 提供托管接入。[远程连接](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/docs/user/remote-access.md) · [托管隧道](https://github.com/pingdotgg/t3code/blob/b663429d68987eb28ce7d2f5d7f2ee5f43da65d4/docs/internals/06_t3-connect.md)
- Lody 的公开客户端用工作区和机器身份路由消息，Loro Streams 支持 WebSocket 与 HTTP。加密工作区还可选择 iroh 直连或中继。公开源码能确认客户端路径，线上中继部署和覆盖率待实际验证。[Streams 通信](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/apps/cli/src/platform/README.md) · [iroh 路由](https://github.com/lodyai/lody/blob/0d56d49f67965f257aa5511ef5998f928108767b/specs/e2ee-foundations.zh.md#L370)

## 建议的 v1 连接契约

Node 部署使用 `@hono/node-server` 和 `ws`，将 HTTP 路由与 WebSocket 升级放在同一个服务监听器上。反向代理只需一个公网入口。把发送和落库放在 HTTPS 请求中，实时通道断开时，客户端还能用相同的消息 ID 查询投递结果。[Hono Node.js WebSocket 文档](https://hono.dev/docs/getting-started/nodejs#websocket)

1. **识别服务。** 客户端规范化 HTTPS 地址，请求 `GET /api/server-info` 获取实例 ID、显示名、协议版本、登录方式和公开品牌信息。首次连接展示实际域名。连接二维码只带地址与预期实例 ID，邀请凭据另用有期限、单次兑换的邀请链接。
2. **登录。** 在选定实例下登录，读取 `GET /api/me` 得到账号、角色和启用模块。每台设备建立自己的会话。账号 ID、缓存和待发队列都按实例区分。切换实例或退出时断开旧连接，清理当前身份的私有视图，阻止跨实例投递。
3. **发送。** HTTPS 负责命令、消息、附件和历史。`POST /api/conversations/:id/messages` 接收客户端消息 ID，服务端先验证成员与权限，落库后返回消息 ID 和会话顺序号。响应丢失时重用同一客户端消息 ID。
4. **订阅。** 每个前台客户端维持一条 `WSS /api/events`，复用它推送群消息、Agent 文本增量、任务、设备请求和未读变化。Web 用同源会话和 Origin 校验。原生宿主可用已认证的 HTTPS 请求换取短期单次票据，在首帧验证。授权通过后才接受订阅，服务端还要校验具体会话的读取权。
5. **恢复。** 断线后带抖动退避重连。重新登录或恢复已有会话后，按各会话最后确认的顺序号补历史，按消息版本更新流式快照。游标过期时取当前可见范围的新快照。WebSocket 不可达时，用相同游标走 HTTPS 增量拉取。设备回到前台也执行补拉。
6. **后台。** 服务端在客户端离线时继续执行。Android 可接入适用机型的厂商推送或聚合通道，海外发行版可接 FCM。推送只携带最少的唤醒信息。打开后重新鉴权拉取实际内容。等待手机执行的操作保存为待办，凭操作 ID 和回执处理重复投递。

反向代理应支持 WebSocket 升级，空闲超时长于心跳间隔。网络切换、服务重启、授权撤回和客户端版本不兼容都要给出明确的连接状态。撤销会话或角色后，服务端同步收回存量连接的相关订阅和工具权限。

### 最先验证的故障场景

| 故障 | 通过条件 |
| --- | --- |
| 反向代理未开启 WebSocket 升级 | 自动进入 HTTPS 拉取模式，消息仍可送达。升级恢复后从游标续接。 |
| 消息已保存，手机没收到确认 | 客户端用同一消息 ID 重试，另一台设备仅收到一条消息，Agent 仅执行一次。 |
| Wi-Fi 切到蜂窝网络时 Agent 正在回复 | 连接恢复后按快照版本补齐回复，既有文本不重复追加。 |
| 账号退出或群成员被移除 | 同步终止对应订阅，旧票据无法重新获取该范围的消息。 |
| 同一个客户端连接两个独立部署 | 两个实例即使存在同名账号，令牌、缓存、草稿和待发消息也按实例隔离。 |

## 账号与国内登录

Hono 5 挂载 Better Auth 的 `/api/auth/*`，业务接口和实时连接都从同一套会话解析账号。国内首选邀请码与手机号验证码，用户登录后可主动绑定微信。海外可配邮箱登录。首个管理员在部署初始化时创建，此后由管理员邀请或授权，外部身份登录默认没有管理权限。[Hono 集成](https://better-auth.com/docs/integrations/hono) · [手机号插件](https://better-auth.com/docs/plugins/phone-number)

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

### 已验证与待验证

2026-12-28 用 Hono 5.0.6、Better Auth 1.7.32 和内存 SQLite 做了临时进程内验证。模拟短信投递后，验证码注册、同一号码两个会话、不同号码独立账号、单设备退出和匿名访问拒绝均通过。微信网站 Provider 生成了指向官方扫码入口的授权 URL。该版本内置支持范围为 `WebsiteApp`。[Provider 源码](https://github.com/better-auth/better-auth/blob/v1.7.32/packages/core/src/social-providers/wechat.ts)

正式接入仍需在真实域名上验证运营商送达、微信回调、手机号与各微信端身份绑定、Electron 和 Android 回跳、境内网络切换及推送到达。测试期间未发送真实短信或使用真实微信凭据。
