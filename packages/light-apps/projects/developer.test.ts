import { expect, test, vi } from 'vitest'
import { appRequest } from '../widgets/client'
import { appSummary, asksAboutApp } from '../app-chat'
import { developProject, NeedsApproval, readProposal } from './developer'
import { requestedKind } from './protocol'

const header = JSON.stringify({ title: '习惯', entry: 'index.html', dependencies: {}, functions: {},
  tests: [{ action: 'click', selector: '#track' }, { action: 'expectText', selector: '#count', value: '1' }] })
const response = header + '\n--- file: index.html\n<button id="track">记录</button>\n--- end\n--- file: app.js\nlet count = 0\n--- end'

test.each([
  ['/web 做一个网站', 'web'], ['/react 做个花园', 'react'], ['/plugin 换算器', 'plugin'],
  ['给我做一个交互网页', 'web'], ['帮我做个 React 应用', 'react'], ['写一个单位换算插件', 'plugin'],
  ['做一个习惯打卡应用', undefined], ['帮我做一款多功能 App', 'web'],
])('routes %s to the correct local project type', (text, kind) => {
  expect(requestedKind(appRequest(text)!)).toBe(kind)
})

test('应用对话解释当前操作，过滤模型附带的检查细节', () => {
  expect(asksAboutApp('怎么添加训练动作？')).toBe(true)
  expect(asksAboutApp('为什么没记录？帮我改成自动保存')).toBe(false)
  expect(appSummary('已完成组数会立即更新。本次修正冒烟测试，预期文本改为 1 / 18。')).toBe('已完成组数会立即更新。')
  expect(appSummary('设置每组休息 1.5 分钟。')).toBe('设置每组休息 1.5 分钟。')
  expect(appSummary('<div>已保存</div>')).toBe('')
})

test('keeps simple applications in the existing editor and help requests in chat', () => {
  expect(requestedKind('帮我做个记账轻应用')).toBeUndefined()
  expect(requestedKind('做个应用')).toBeUndefined()
  expect(appRequest('如何写一个网页应用？')).toBeUndefined()
})

test('creates multiple files and handles a scoped revision atomically', () => {
  const project = readProposal(response, 'web')
  expect(project.files['app.js']).toBe('let count = 0')
  const revised = readProposal('{}\n--- file: app.js\nconst count = 2\n--- end', 'web', project)
  expect(revised.files['app.js']).toBe('const count = 2')
  expect(revised.files['index.html']).toBe(project.files['index.html'])
  expect(revised.tests).toEqual(project.tests)
  expect(() => readProposal(response.slice(0,-5), 'web', project)).toThrow()
  expect(() => readProposal('{}\n--- file: ../app.js\ntext\n--- end', 'web', project)).toThrow()
  expect(project.files['app.js']).toBe('let count = 0')
})

test('only forwards the user-facing part of a generated summary to the development topic', () => {
  const summary = vi.fn()
  const reply = (text: string) => response.replace(header, JSON.stringify({ ...JSON.parse(header), summary: text }))
  readProposal(reply('点「记录」更新次数。冒烟测试通过，选择器 #count。'), 'web', undefined, summary)
  expect(summary).toHaveBeenCalledWith('点「记录」更新次数。')
  readProposal(reply('<script>save()</script>'), 'web', undefined, summary)
  expect(summary).toHaveBeenCalledOnce()
})

test('accepts legacy full HTML and inline file manifests without generated checks', () => {
  const html = '<html><title>记录</title><body>记录</body></html>'
  const project = readProposal(html, 'web')
  expect(project).toMatchObject({ title: '记录', entry: 'index.html', files: { 'index.html': html }, tests: [] })
  expect(readProposal(JSON.stringify({ title: project.title, entry: project.entry, files: project.files }), 'web')).toEqual(project)
})

test('sends only recent requests and synthetic preview evidence for a single repair', async () => {
  const model = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce('{}\n--- file: app.js\nlet count = 1\n--- end')
  const verify = vi.fn().mockRejectedValueOnce(new Error('Expected 1 at #count. Preview: 0')).mockResolvedValueOnce('ready')
  const result = await developProject({ model, kind:'web', goal:'改一下', history:['omit-me','a','b','c'],
    step: vi.fn(), progress: vi.fn(), verify, signal:new AbortController().signal })
  expect(model).toHaveBeenCalledTimes(2)
  const retry=JSON.parse(model.mock.calls[1][0].split('\n').at(-1))
  expect(retry).toMatchObject({ diagnostic: expect.stringContaining('#count'), history: ['a','b','c'], request:'改一下' })
  expect(retry.project.files['app.js']).toBe('let count = 0')
  expect(result.project.files['app.js']).toBe('let count = 1')
})

test('an unapproved dependency download cannot trigger another model call', async () => {
  const model = vi.fn().mockResolvedValue(response)
  await expect(developProject({ model, kind:'web', goal:'test', history:[], step:vi.fn(), progress:vi.fn(),
    signal:new AbortController().signal, verify: async () => { throw new NeedsApproval('declined') } })).rejects.toThrow('declined')
  expect(model).toHaveBeenCalledOnce()
})
