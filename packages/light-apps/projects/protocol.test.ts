import { expect, test } from 'vitest'
import { appKind, explicitProjectKind, projectPrompt, requestedKind } from './protocol'

test.each([
  '做个旅行记账本', '帮我做一个记账应用，按类别显示合计和图表', '写个分账计算器',
  '旅行手记轻应用', '健身打卡表', '做个习惯打卡应用', 'Build a daily habit tracker app',
  'Make a travel expense tracker', 'a calculator widget',
])('uses the local widget for %s across creation entry points', request => {
  expect(appKind(request)).toBeUndefined()
  expect(appKind('/app ' + request)).toBeUndefined()
  expect(requestedKind(request)).toBeUndefined()
})

test.each([
  '帮我做一个健身教练应用', '居家跟练小工具', '轻应用，番茄钟', '习惯打卡，带专注计时器',
  '带倒计时的计算器', '旅行记账本，分类切换带动画', '能在画布上手写的手记', '可拖拽的清单',
  '带动态交互图的记账应用', '带多个页面的习惯打卡应用',
  'Build a workout coach', 'a stopwatch widget', 'a timer for stretching', 'a countdown for breaks',
  'calculator with animated digits', 'Canvas drawing widget', 'a drag-and-drop planner',
])('uses the browser capabilities required by %s even for a widget request', request => {
  expect(appKind(request)).toBe('web')
  expect(appKind('/app ' + request)).toBe('web')
  expect(requestedKind(request)).toBe('web')
})

test.each([
  ['用 React 做个记账本', 'react'], ['用 TSX 写一个计时器', 'react'],
  ['习惯打卡，拆成多个独立的组件', 'react'], ['a calculator built from two reusable components', 'react'],
  ['做个只有一个输入组件的计算器', undefined], ['做一个多页的日记应用', 'web'],
  ['写一个供其他应用调用的单位换算插件', 'plugin'], ['Build a currency conversion plugin', 'plugin'],
  ['做一个支持英制和公制的换算插件', 'plugin'], ['单位换算插件', 'plugin'], ['Currency conversion plugin', 'plugin'],
  ['做个调用自定义汇率插件的记账本', 'web'], ['Build an app that calls a local plugin', 'web'],
  ['做个记录插件使用次数的轻应用', undefined], ['做个记账本，无需插件', undefined],
  ['Build a plugin manager website', 'web'], ['Make a calculator without a plugin', undefined],
  ['做个调用本机插件的网页', 'web'], ['Make a React app that uses a calendar plugin', 'react'],
  ['/web 用 React 风格的记账界面', 'web'], ['/react 做一个网页', 'react'], ['/plugin 计算器', 'plugin'],
] as const)('selects the requested project for %s', (request, kind) => {
  expect(appKind(request)).toBe(kind)
  expect(requestedKind(request)).toBe(kind)
})

test('explicit routing separates commands from inferred runtime needs', () => {
  expect(explicitProjectKind('/web 计时器')).toBe('web')
  expect(explicitProjectKind('/REACT 记账本')).toBe('react')
  expect(explicitProjectKind('/plugin 日期换算')).toBe('plugin')
  expect(explicitProjectKind('写一个倒计时小工具')).toBeUndefined()
})

test.each([['web', 'index.html'], ['react', 'src/main.tsx'], ['plugin', 'plugin.js']] as const)(
  'keeps the %s provider prefix and supplies checks for its sandbox', (kind, entry) => {
    const prompt = projectPrompt(kind, '单位换算')
    expect(prompt.startsWith('FIOLY_PROJECT_V1\nBuild a working, polished ' + kind + ' ')).toBe(true)
    const manifest = JSON.parse(prompt.split('\n')[2])
    expect(manifest.entry).toBe(entry)
    if (kind === 'plugin') {
      expect(manifest.tests).toEqual([])
      expect(prompt).toContain('handle(input,db)')
    } else {
      expect(manifest.tests).toMatchObject([{ action: 'fill' }, { action: 'click' }, { action: 'expectText' }])
      expect(prompt).toContain('window.fioly')
    }
    expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({ kind, request: '单位换算' })
  },
)
