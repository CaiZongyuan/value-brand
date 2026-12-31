import { checklistInstructionFor } from './seed.ts'

export function aboutApps(text: string) {
  if (ledgerRequest(text) && /如何|怎么|怎样|\bhow\b/i.test(text)) return true
  if (/(?:应用|app).{0,10}(?:怎么用|如何使用|怎样使用|怎么操作)|\bhow (?:do i|can i|to) use (?:this|the|an) app\b/i.test(text)) return true
  return /轻应用|輕應用|小应用|开发助手|制作应用|应用插件|本机应用|生成应用|做个应用|制作页|(?:应用|app).{0,10}(?:生成|开发|示例)|(?:怎么|如何|怎样).{0,15}(?:应用|小工具|记账本|账本)|\/app\b|\b(?:widgets?|light apps?|app builder|build an app|create an app)\b/i.test(text)
}

export function ledgerRequest(text: string) {
  return /记[账帐]本?|[账帐]本|旅行开销|费用记录|收支记录|\b(?:ledger|expense (?:tracker|log|book)|travel budget)\b/i.test(text)
}

export function splitRequest(text: string) {
  return /分[账帐]|多人均摊|平摊|AA制|\bsplit(?:ting)? (?:the |a |group )?(?:bill|costs?|expenses?)\b|\b(?:bill|expense) splitting\b/i.test(text)
}

// The ledger strips this prefix before parsing an amount and category. Keep
// numeric workouts such as “log 20 push-ups” out of the expense form.
export const expenseCommand = /^(?:请|帮我|请帮我|给我)?再?(?:记(?:上|下|录)?一笔|记个账|记账(?!本)|(?:新增|添加|加|录入)一笔)|^(?:please )?(?:log|add|record) (?:an? |another |one more )?(?:expense\b|payment\b|(?=\$|\d(?![\d.]*\s*(?:workouts?|sets?|reps?|push[ -]?ups?|squats?|minutes?|miles?|km|kg)\b)))/i

// Strip polite lead-ins only for classification. Match actions at the start of
// the clause so mentions in questions and negative requests stay in chat.
const chinesePrefix = /^(?:(?:麻烦你?|请你?|你?(?:能不能|能否|可以|能(?!做什么))|可不可以|帮我|帮忙|给我|为我|我?想(?:让你)?|我?要(?!一?[个款本])|我希望你?|再|也|另外?|顺便)\s*)+/
const englishPrefix = /^(?:(?:please|(?:can|could|would) you|help me|i (?:want|need|would like) (?:you )?to|i['’]d like (?:you )?to|also)\s+)+/i
const inlineTool = /分[账帐]工具|旅行(?:收藏夹|分账)|打卡表|追踪器|\bhabit tracker\b/i

function requestsApp(request: string) {
  const chinese = /^(?:(?:用|使用|基于)\s*(?:react|tsx|jsx|html5?|web)\s*)?(?:制作|做|创[建作]|新建|设计|生成|写|搭建?|开发|建(?!议)|弄|搞|整|来|(?:我?要|我需要)(?=一?[个款本])|把.{1,32}做成)/i
  const english = /^(?:build|create|make|design|develop|write|code|generate|(?:i (?:want|need|would like)|i['’]d like)(?= (?:an?|another|my own) ))\s+/i
  const verb = request.match(chinese) ?? request.match(english)
  if (!verb) return false
  const target = request.slice(verb[0].length).trim().split(/[，,]/, 1)[0]
  const discussion = /怎么|如何|怎样|为什么|哪里|在哪|什么|多少钱|多久|收费吗|只有.{0,4}示例|尚未提供|不可用|介绍|讲解|解释|教程|方法|指南|故事|推荐|\b(?:how to|tutorial|article|guide|story|explanation|recommendation)\b/i
  const existing = /^(?:的|了|过|it\b|(?:the|this) (?:app|widget)\b)/i
  const excluded = /(?:不需要|不要|不用|无需)(?:做|生成)?(?:应用|app)|\b(?:no|without|not) (?:an? )?(?:app|widget)\b|\b(?:job|college|visa|scholarship) application\b/i
  if (discussion.test(target) || existing.test(target) || excluded.test(target)) return false
  const tool = /应用(?!题|文|场景)|工具|小程序|计算器|记录器|计时器|番茄钟|倒计时|打卡器|习惯打卡|健身教练|交互(?:图表|表单)|网页|网站|插件|多文件(?:工程|项目)/
  const englishTool = /\b(?:app|application|widget|calculator|timer|countdown|tracker|(?:fitness|workout) coach|bill splitter|interactive (?:chart|form|tool)|web(?:site|app| page)?|plugin|react|tsx|jsx|html5?|canvas)\b/i
  return tool.test(target) || englishTool.test(target) || inlineTool.test(target) || ledgerRequest(target)
}

function usageQuestion(request: string) {
  if (/^(?:为什么|怎么回事|介绍一下|解释一下|what is this|why)$/i.test(request)) return true
  const how = /(?:怎么|如何|怎样|在哪[里儿]?|哪里)(?:用|使用|操作|打开)(?:呢|啊|呀)?$|有哪些功能|(?:能|可以)做什么|^支持.+吗$/
  const english = /\b(?:how (?:to|can i|do i|should i) (?:get started|use (?:it|this))|how does (?:it|this) work|what can (?:it|this) do)\b/i
  if (how.test(request) || english.test(request)) return true
  const question = /怎么|如何|怎样|为什么|哪里|在哪|介绍一下|解释一下|(?:能|可以|有).+吗$|\b(?:how|what|where|why|explain|can i|does)\b/i
  if (!question.test(request)) return false
  const reference = /这个应用|这个功能|按钮|预览|\b(?:(?:the|this|my|your) (?:app|widget)|button|preview)\b/i
  const operation = /添加|新增|记录|记一笔|记账|打卡|保存|修改|删除|查看|开始|导出|设置|\b(?:add|log|record|save|start|edit|delete|view|entries|history|export)\b/i
  const tutorial = /(?:怎么|如何|怎样).{0,10}(?:做|开发|制作|创建)|\bhow\b.{0,24}\b(?:build|develop|create)\b/i
  return reference.test(request) || (operation.test(request) && !tutorial.test(request))
}

function operatesOnData(request: string) {
  const feature = /功能|按钮|字段|入口|倒计时|计时器|图表|\b(?:feature|button|field|tracking|categories|timer|chart)\b/i
  if (/^(?:添加|新增|add\b)/i.test(request) && feature.test(request)) return false
  if (expenseCommand.test(request) || /^(?:log|record) \d/i.test(request)) return true
  const check = /^(?:(?:今天|今日)?打卡|勾选|把.{1,32}(?:勾上|勾选|取消勾选)|check off\b|mark .{1,32} (?:as )?(?:done|packed|complete)\b)/i
  const edit = /^(?:把.{0,16}(?:一笔|记录).{0,8}(?:改为|改成|删掉|清空)|(?:change|edit|update|remove) (?:the |my )?(?:last|previous|first) (?:expense|entry|workout)\b)/i
  const action = /^(?:开始|继续|结束|暂停|完成|记录|记下|录入|添加|新增|删除|清空|查看|看看).{0,16}(?:训练|运动|跑步|动作|一组|深蹲|俯卧撑|体重|倒计时|记录|一笔|支出|合计|历史)/
  const english = /^(?:record|log|add|start|finish|complete|delete|show|view)\b.{0,32}\b(?:workouts?|sessions?|exercises?|sets?|reps?|runs?|push[ -]?ups?|squats?|weight|timer|entries|entry|expenses?|payments?|history|total)\b/i
  return check.test(request) || edit.test(request) || action.test(request) || english.test(request)
}

function requestsRevision(request: string) {
  if (/文章|这段话|出行清单|旅行计划|\b(?:article|paragraph|packing list)\b/i.test(request)) return false
  const change = /^(?:继续|(?:为|给|让)?(?:它|这个应用|这个工具|每一?项|账本)\s*)?(?:加上|加入|加个|加一[个项]|增加|新增|添加|支持|改成|改为|改一下|换成|去掉|把.{1,35}(?:改|换|移|删|做得)|修改|升级|优化|完善|改进|修复|太简单)/
  const english = /^(?:add|include|support|change|revise|improve|upgrade|remove|fix|make (?:this|it|the)|(?:it['’]s |this is )?too simple)\b/i
  return change.test(request) || english.test(request)
}

export function appIntent(text: string, current: boolean): 'create' | 'revise' | 'use' | 'ask' | undefined {
  const prompt = text.trim()
  if (prompt.startsWith('/')) return /^\/(?:app|web|react|plugin)(?:\s|$)/i.test(prompt) ? 'create' : undefined
  const requests = prompt.split(/[。！？!?；;\n]+|[，,](?=\s*(?:帮我|请|另外|再帮我|改成|please |can you ))/i)
    .map(part => part.trim().replace(chinesePrefix, '').replace(englishPrefix, ''))
  if (requests.some(requestsApp)) return 'create'
  if (!current) return
  // A user may describe a problem first, then explicitly request a change.
  let question = false
  for (const request of requests) {
    if (usageQuestion(request)) question = true
    else if (operatesOnData(request)) return 'use'
    else if (requestsRevision(request)) return 'revise'
  }
  if (question) return 'ask'
}

export function inlineIntent(text: string, appRequested: boolean, current: boolean) {
  const intent = appIntent(text, current)
  if (intent === 'ask' || text.trimStart().startsWith('/')) return
  // Legacy inline callers pass every 'use' message to the expense form.
  if (intent === 'use' && !expenseCommand.test(text.trim())) return
  if (intent === 'create' && !appRequested && !ledgerRequest(text) && !inlineTool.test(text)) return
  return intent
}

export function personalChatInstruction(text: string) {
  if (!aboutApps(text)) return checklistInstructionFor(text)
  return 'Fioly 客户端内置轻应用。用户问使用方法或排错时，按当前问题给出具体操作。' +
    '请让用户直接在私聊说需求，例如“帮我做一个健身教练应用”。也可以从「应用 → 创建应用」开始。助手自动选择实现方式，省略技术类型、代码、文件等开发细节。' +
    '支持对话内生成时，可在主对话、话题或个人模式说「做个旅行记账本」，在回复中试用并保存。继续说「加上多人分账」可核对接收方并试用新版。' +
    '在原对话里查看预览、直接说想改什么，再点「保存到应用」。修改时打开应用点「让助手修改」，或回到最近话题。需要快捷命令时可用 /app 加需求。' +
    '如果助手没有连上，先点「重新检测」，也可「连接自己的模型」。密钥只在模型设置输入。' +
    '日常计算和数据默认留在创建端。实例支持个人同步时，可从应用中选择同步范围，再从另一设备的「应用 → 从其他设备接续应用」打开。也可导出导入备份。多人共用可创建协作空间。' +
    '聊天中看不到用户本机的应用、页面和实例版本，不能声称已经查看、创建、修改或保存。'
}
