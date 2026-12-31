import { expect, test } from 'vitest'
import { asksAboutApp } from './app-chat'
import { appIntent, expenseCommand, inlineIntent, personalChatInstruction } from './guidance'

test.each([
  '帮我做一个健身教练应用', '做一个带休息倒计时的健身教练', '做个旅行记账本',
  '帮我做个旅行收藏夹，按城市收录我发来的酒店链接', '请用 React 做一个训练计时器',
  '能不能帮我弄个习惯打卡的小工具？', '我想要一个番茄钟', '另做一个查价插件',
  '我要做个训练记录器', '我想让你帮我做个记账工具', '加上多人分账。再做一个健身教练应用',
  '再帮我做一个新的应用，不要联网', 'Could you build me a fitness coach with a rest timer?',
  'Make a travel expense tracker', 'I’d like a habit tracker', 'Create a new website to log my workouts',
  'Build a personal finance application',
  '/app', '/web 旅行收藏夹', '/react add a timer', '/plugin how to convert units',
])('an explicit new request takes precedence over the current app — %s', text => {
  expect(appIntent(text, false)).toBe('create')
  expect(appIntent(text, true)).toBe('create')
  expect(asksAboutApp(text)).toBe(false)
})

test.each([
  ['revise', '加上多人分账'], ['revise', '给每项加一个负责人'], ['revise', '加上每晚预算，降到预算内时提醒我'],
  ['revise', '太简单了，丰富一下训练流程'], ['revise', '为什么没记录？帮我改成自动保存'],
  ['revise', '给这个应用加一个记录训练的按钮'], ['revise', '把休息倒计时改成可以调整的'],
  ['revise', '添加一个训练倒计时'], ['revise', '让它支持多人分账'], ['revise', '给它加个图表'],
  ['revise', '你能给我添加一个训练倒计时吗？'],
  ['revise', 'Can you add a rest timer?'], ['revise', 'Make it easier to log workouts'],
  ['revise', 'Add a feature to record workouts'], ['revise', 'Please add expense categories'],
  ['revise', 'Add a workout history chart'], ['revise', 'Make the app easier to use'],
  ['use', '再记一笔'], ['use', '帮我记一笔 车费 12.75 元'], ['use', '记录今天的训练，深蹲 20 次'],
  ['use', '把护照勾上'], ['use', '开始训练'], ['use', '完成一组'], ['use', '今天打卡'],
  ['use', '删除昨天的记录'], ['use', '再加一笔'], ['use', '继续训练'], ['use', 'Start a session'],
  ['use', '把上一笔改成 20 元'], ['use', 'Change the last expense to $8'],
  ['use', 'record workout'], ['use', 'Log my workout'], ['use', 'Add another expense for $5'],
  ['use', 'Mark passport as packed'], ['use', 'Show my workout history'],
  ['ask', '怎么用？'], ['ask', '怎么添加训练动作？'], ['ask', '怎么添加一个训练动作？'],
  ['ask', '你做的应用怎么用'], ['ask', '记账本怎么记一笔？'], ['ask', '在哪里查看训练记录？'],
  ['ask', '支持多人分账吗？'], ['ask', '这个应用可以做什么？'], ['ask', '能做什么？'],
  ['ask', '怎么添加一笔消费？'], ['ask', 'Where can I see my previous entries?'],
  ['ask', 'How does the app work?'], ['ask', 'How do I get started?'], ['ask', 'Can I add an expense?'],
  ['ask', 'How do I add an exercise?'], ['ask', 'What can this app do?'], ['ask', 'How do I use the app you made?'],
])('only routes %s with a current app — %s', (intent, text) => {
  expect(appIntent(text, false)).toBeUndefined()
  expect(appIntent(text, true)).toBe(intent)
  expect(asksAboutApp(text)).toBe(intent === 'ask')
})

test.each([
  '', '/application', '/other build an app', '出行清单', '帮我做一份出行清单', '去京都五天要带什么？',
  '给我做一份健身计划', '帮我做一道数学应用题', '你会做一个应用吗？', '怎么开发一个小程序？',
  '制作轻应用只有四个示例，为什么？', '做一个应用需要多少钱？', '我想知道怎么做旅行记账本',
  '制作轻应用入口在哪里？', '做一个旅行记账本需要注意什么？', '怎么用 React 创建一个应用？',
  '如何使用手机拍照？', '帮我写个关于 App 的故事', '帮我做一个出行清单不需要应用', '修改下面这篇文章',
  '不要帮我做一个应用', '请先别做健身应用', '不用加上多人分账', '不要记一笔', '明天天气怎么样？',
  'Make a packing list', 'How can I build an app?', 'What is a habit tracker?', 'Where is Kyoto?',
  'I need help with an app', 'What time is it?', 'How do I use React to build an app?',
  'Make a packing list without an app', 'What should I see in Kyoto?', 'What is a workout?',
  'Write a job application',
  'Please do not create a web app', 'Don’t log a workout', 'Can you explain how to make an app?',
])('leaves ordinary chat, instructions and refusals alone — %s', text => {
  expect(appIntent(text, false)).toBeUndefined()
  expect(appIntent(text, true)).toBeUndefined()
})

test('workout counts stay out of the legacy expense form', () => {
  for (const text of ['Log 20 push-ups', 'Record 5km', '记录深蹲 20 次']) {
    expect(appIntent(text, true)).toBe('use')
    expect(expenseCommand.test(text)).toBe(false)
    expect(inlineIntent(text, false, true)).toBeUndefined()
  }
  expect('Log 25 lunch'.replace(expenseCommand, '')).toBe('25 lunch')
})

test('ordinary lists keep the checklist prompt and the old inline API excludes questions', () => {
  expect(personalChatInstruction('给我做一份出行清单')).toContain('Markdown')
  expect(personalChatInstruction('你做的应用怎么用')).toContain('应用 → 创建应用')
  expect(inlineIntent('怎么添加一个训练动作？', false, true)).toBeUndefined()
  expect(inlineIntent('做个旅行记账本', false, false)).toBe('create')
  expect(inlineIntent('加上多人分账', false, true)).toBe('revise')
  expect(inlineIntent('再记一笔', false, true)).toBe('use')
})
