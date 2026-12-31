import { checklistInstructionFor } from './seed.ts'

export function aboutApps(text: string) {
  if (ledgerRequest(text) && /如何|怎么|怎样|\bhow\b/i.test(text)) return true
  return /轻应用|輕應用|小应用|开发助手|制作应用|应用插件|本机应用|生成应用|做个应用|制作页|(?:应用|app).{0,10}(?:生成|开发|示例)|(?:怎么|如何|怎样).{0,15}(?:应用|小工具|记账本|账本)|\/app\b|\b(?:widgets?|light apps?|app builder|build an app|create an app)\b/i.test(text)
}

export function ledgerRequest(text: string) {
  return /记[账帐]本?|[账帐]本|旅行开销|费用记录|收支记录|\b(?:ledger|expense (?:tracker|log|book)|travel budget)\b/i.test(text)
}

export function splitRequest(text: string) {
  return /分[账帐]|多人均摊|平摊|AA制|\bsplit(?:ting)? (?:the |a |group )?(?:bill|costs?|expenses?)\b|\b(?:bill|expense) splitting\b/i.test(text)
}

export const expenseCommand = /^(?:请|帮我|请帮我|给我)?(?:再)?(?:记(?:上|下|录)?一笔|记个账|记账|新增一笔|添加一笔|录入一笔)|^(?:please )?(?:log|add|record) (?:an? |another |one more )?(?:expense|payment|(?=[\d$]))/i

export function inlineIntent(text: string, appRequested: boolean, current: boolean) {
  if (/^(?:\/|\s*$)|不要|不用|不想|不必|如何|怎样|怎么|为什么|为何|哪里|在哪|没法|不能|不可用|只有.{0,4}示例|尚未提供|介绍|讲解|解释|教程|方法|\b(?:how (?:can|do|to|would|should)|explain|do not|don't)\b/i.test(text)) return
  const create = /(?:做|创建|设计|生成|制作|写|搭建|开发|建)(?:出)?(?:一个|个|一款|一份|一本)?[^。？\n]{0,48}(?:记[账帐]|[账帐]本|旅行开销|费用记录|收支记录|分账工具|旅行收藏夹|打卡表|追踪器)|\b(?:build|create|make|design)\b.{0,48}\b(?:ledger|expense (?:tracker|log|book)|travel budget|habit tracker)\b/i
  if (create.test(text)) return 'create'
  if (current) {
    if (expenseCommand.test(text)) return 'use'
    if (/^(?:(?:请|帮我|给我|再|继续|也|为它|给它|这个应用|账本|给账本)\s*)*(?:加上|加个|加一[个项]|增加|新增|添加|支持|改成|改为|把.{1,35}改|修改|升级|优化|太简单了)|^(?:please )?(?:add|include|support|change|revise|improve|upgrade)\b|^too simple/i.test(text)) return 'revise'
  }
  if (appRequested) return 'create'
}

export function personalChatInstruction(text: string) {
  if (!aboutApps(text)) return checklistInstructionFor(text)
  return 'Fioly 客户端内置轻应用。用户问使用方法或排错时，按当前问题给出具体操作。' +
    '支持对话内生成时，在主对话、话题或个人模式直接说「做个旅行记账本」，在回复中试用并保存，继续说「加上多人分账」可核对源码接收方并试用新版，确认后发布。' +
    '也可在私聊输入 /app 加需求（如 /app 做一个旅行分账计算器），或从「应用 → 制作轻应用」进入。' +
    '制作会打开独立的本机开发话题，可以查看编写进度、交互检查、修复及版本记录。核对接收方后点「生成轻应用」，试用再「保存到应用」。修改已保存的应用用「开发与版本」，也能从「最近话题」继续。' +
    '「应用 → 新建工程」可选网页应用、React 工程、自定义插件，也可用 /web、/react 或 /plugin 加需求。工程可在文件面板编辑、运行检查和发布到本机。依赖下载和外部调用需要用户确认。' +
    '如果只看到示例、粘贴 HTML 或提示实例尚未提供开发助手，说明当前客户端没有获得专用生成能力，能聊天也可能出现。' +
    '请管理员更新服务端后点「重新检测」，或在制作页「连接自己的模型」。没有这些按钮时先更新客户端。' +
    '个人模式也可配置模型后从「应用」进入。密钥仅在模型设置里输入。' +
    '日常计算和数据默认留在创建端，跨端需导出导入或在支持的实例中创建协作空间。' +
    '聊天中看不到用户本机的应用、页面和实例版本，不能声称已经查看、创建、修改或保存。'
}
