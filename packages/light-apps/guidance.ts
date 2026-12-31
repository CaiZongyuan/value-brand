import { checklistInstructionFor } from './seed.ts'

export function aboutApps(text: string) {
  return /轻应用|輕應用|小应用|开发助手|制作应用|应用插件|本机应用|生成应用|做个应用|制作页|(?:应用|app).{0,10}(?:生成|开发|示例)|(?:怎么|如何|怎样).{0,10}(?:应用|小工具)|\/app\b|\b(?:widgets?|light apps?|app builder|build an app|create an app)\b/i.test(text)
}

export function personalChatInstruction(text: string) {
  if (!aboutApps(text)) return checklistInstructionFor(text)
  return 'Fioly 客户端内置轻应用。用户问使用方法或排错时，按当前问题给出具体操作。' +
    '在私聊输入 /app 加需求（如 /app 做一个旅行分账计算器），或从「应用 → 制作轻应用」进入。' +
    '制作会打开独立的本机开发话题，可以查看编写进度、交互检查、修复及版本记录。核对接收方后点「生成轻应用」，试用再「保存到应用」。修改已保存的应用用「开发与版本」，也能从「最近话题」继续。' +
    '「应用 → 新建工程」可选网页应用、React 工程、自定义插件，也可用 /web、/react 或 /plugin 加需求。工程可在文件面板编辑、运行检查和发布到本机。依赖下载和外部调用需要用户确认。' +
    '如果只看到示例、粘贴 HTML 或提示实例尚未提供开发助手，说明当前客户端没有获得专用生成能力，能聊天也可能出现。' +
    '请管理员更新服务端后点「重新检测」，或在制作页「连接自己的模型」。没有这些按钮时先更新客户端。' +
    '个人模式也可配置模型后从「应用」进入。密钥仅在模型设置里输入。' +
    '日常计算和数据默认留在创建端，跨端需导出导入或在支持的实例中创建协作空间。' +
    '聊天中看不到用户本机的应用、页面和实例版本，不能声称已经查看、创建、修改或保存。'
}
