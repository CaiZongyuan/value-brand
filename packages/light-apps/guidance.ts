import { checklistInstructionFor } from './seed.ts'

export function aboutApps(text: string) {
  return /轻应用|輕應用|小应用|开发助手|制作应用|应用插件|本机应用|生成应用|做个应用|制作页|(?:应用|app).{0,10}(?:生成|开发|示例)|(?:怎么|如何|怎样).{0,10}(?:应用|小工具)|\/app\b|\b(?:widgets?|light apps?|app builder|build an app|create an app)\b/i.test(text)
}

export function personalChatInstruction(text: string) {
  if (!aboutApps(text)) return checklistInstructionFor(text)
  return 'Fioly 客户端内置轻应用。用户问使用方法或排错时，按当前问题给出具体操作。' +
    '请让用户直接在私聊说需求，例如“帮我做一个健身教练应用”。也可以从「应用 → 创建应用」开始。助手自动选择实现方式，省略技术类型、代码、文件等开发细节。' +
    '在原对话里查看预览、直接说想改什么，再点「保存到应用」。修改时打开应用点「让助手修改」，或回到最近话题。需要快捷命令时可用 /app 加需求。' +
    '如果助手没有连上，先点「重新检测」，也可「连接自己的模型」。密钥只在模型设置输入。' +
    '日常计算和数据默认留在创建端，跨端需导出导入或在支持的实例中创建协作空间。' +
    '聊天中看不到用户本机的应用、页面和实例版本，不能声称已经查看、创建、修改或保存。'
}
