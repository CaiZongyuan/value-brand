# 集成接口

共享类型在 index.ts 和 server.ts。Node 24、TypeScript ESM，内部导入带 .ts 或 .tsx 后缀。所有子模块在自己的目录定义依赖的 SQLite 表和路由，使用唯一前缀。运行期共用一个 DatabaseSync，事务内同步写入。时间戳为毫秒。身份由 c.get('user') 提供。Hono 路由直接注册到 app，带 /api 前缀。业务错误 throw new UserError(message,status)，由入口统一返回 {error:string}。服务工厂同步返回，可以在运行时通过 services 访问已装配的其他模块。构造期间只使用 Base。notify(userId,kind,key) 在业务事务内调用，通知账号重取数据。通用联系人 ID 等于账号 ID。个人助手 ID 为 agent:<userId>，活动助手 agent:events，运营助手 agent:ops。为避免跨用途泄漏，只能在 ops 房间使用管理上下文。

## 身份和同步

- packages/auth/index.ts 导出 createAuth(app, base) 返回 Promise<{ users:()=>User[], authenticate:MiddlewareHandler<AppEnv>, start:()=>void, close:()=>void }>。入口先挂 Better Auth 和公开登录、退出代理，PM 再对 /api/* 挂 authenticate，随后调用同目录 export function mountRealtime(app,base) 注册 /api/me、/api/realtime/token 和 /api/sync。notify 由此模块 export function createNotify(db):Notify。POST /api/login {email,password} 返回 {user:User,token:string}。POST /api/logout。三端使用 Authorization: Bearer 登录返回的 Better Auth session token，Web 也支持 Cookie。GET /api/me 返回 User。GET /api/realtime/token 返回 {token:string}。GET /api/sync?after=0 返回 SyncPage。

## 消息和 Agent

- packages/messaging/index.ts 导出 createChat(app, services):Chat。GET /api/conversations 返回 Conversation[] 并确保 main 存在。POST /api/conversations {kind,title?,peerId?,memberIds?} 返回 Conversation，main 和 ops 各自唯一。GET /api/conversations/:id/messages 返回 Message[] 按时间升序。POST 同路径 Draft 返回 Message。POST /api/conversations/:id/read。POST /api/runs/:id/stop 和 /retry。GET /api/participants 返回 Participant[]。GET /api/invitations 返回 {id,conversationId,title,inviter:string,participantId:string}[]。POST /api/invitations/:id {accept:boolean}。POST /api/conversations/:id/invite {memberIds:string[]}。POST /api/conversations/:id/leave，POST /api/conversations/:id/remove {participantId}。PM 负责界面。每次真人发送后 messaging 调 services.respond(run,onText,signal)，onText 是累计文本。消息权限检查包含 agent:ops 仅限管理员本人和该助手。
- packages/agent/index.ts 导出 createAgent(services):{respond:Respond,close:()=>Promise<void>}。用 Pi Durable、Pi AI 和 Pi Code Mode。拼合 personal、communityModule、files 各自 context，检查 chat.valid。框架在成功时调用 personal.observe。模型从环境 MODEL_BASE_URL、MODEL_ID、MODEL_API_KEY、MODEL_PROVIDER (openai 或 anthropic) 读取。
- packages/files/index.ts 导出 createFiles(app,services):Files。POST /api/files 表单 file 返回 Attachment。GET /api/files/:id 读取附件。消息发送前 messaging 调 files.verify(user,attachments)。生成下载文件的引用用 Markdown 链接 /api/files/:id，PM 处理下载鉴权。messaging 负责维护共享表 attachment_access(attachment_id TEXT,user_id TEXT,room_id TEXT,PRIMARY KEY(attachment_id,user_id,room_id))，退群时同步撤销。files 可读取此表鉴权。

## 业务视图

- packages/personal/index.ts 导出 createPersonal(app,services):Personal。GET /api/profile 返回 Profile。packages/personal/view.tsx 默认导出 React 组件 PersonalView(props:ViewProps & {section:'me'|'tasks'})，另导出 PendingCards(props:ViewProps & {roomId:string}) 用于对话中的审批。负责个人偏好、记忆、技能、计划、日历操作及确认。计划支持 UTF-8 文本提醒及真实模型巡检。服务启动时 PM 调 personal.start()。
- modules/community/index.ts 导出 createCommunity(app,services):Community。modules/community/view.tsx 默认导出 CommunityView(props:ViewProps & {section:'services'|'admin'})，另导出 Handoff(props:ViewProps & {roomId:string;messages:Message[];onClose:()=>void})。管理员与运营助手对话用 POST /api/conversations {kind:'ops'} 获得房间后 openRoom(id)。社群预约、权益与服务请求用模块自有表，管理角色只读业务指标供 Agent 查询。
- apps/mobile/bridge.ts 导出 writeCalendar(event:CalendarEvent):Promise<string>。apps/desktop/main.cjs 为 Electron 入口。两个宿主加载 apps/web/dist 同一份产物，环境 VITE_SERVER_URL 指定默认地址，可在登录页更改。宿主内置配置由 PM 读取。后端开发端口 4310，Centrifugo 端口 8000。

## 界面约定

示例应用 Fioly 默认使用「时光花园」，可切换「经典」预设。登录页和导航读取[产品配置](../../products/vivian.json)中的字标与图标。颜色和字体随[界面预设](../../apps/web/presets.css)及[主题变量](../ui/tokens.css)变化。共用 CSS 变量 --bg、--panel、--fg、--muted、--line、--accent、--serif。视图填满其父级，自己负责内部纵向滚动和响应式。局部类名加前缀。api<T>(path,init) 自带身份、JSON 解析和错误处理，使用 jsonPost。revision 变化时刷新服务器数据，保护未提交草稿。
