// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Conversation, ViewProps } from '../../contracts'
import type { ContextPolicy, ConversationRun, ModelRound, RunInsights } from '../../contracts/agent'
import { setLocale } from '../../ui/i18n'
import { ConversationBar } from '../ConversationBar'
import { RunHistory } from '../RunHistory'
import RunReport from '../RunReport'
import ContextPanel from './index'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
HTMLElement.prototype.scrollTo = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))

let approved = false
let touch = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const radio = (name: string | RegExp) => screen.getByRole('radio', { name })
const tab = (name: string) => screen.getByRole('tab', { name })
const room: Conversation = {
  id: 'chat/1', kind: 'main', ownerId: 'me', members: [], title: 'Room', unread: 0, preview: '', updatedAt: 0,
}
const policy: ContextPolicy = { version: 0, historyLimit: 48, memoryEnabled: true, afterSeq: 0 }
const context = { instructions: 120, history: 600, input: 80, tools: 200 }
function request(index: number, history: number): ModelRound {
  return {
    index, status: 'done', context: { ...context, history }, durationMs: 340, offsetMs: (index - 1) * 500,
    inputTokens: 1234, outputTokens: 567, firstTokenMs: 102, thinkingMs: 37, reasoningTokens: 22,
    cacheReadTokens: 511, cacheWriteTokens: 0, toolNames: [],
  }
}
const latest: ConversationRun = {
  runId: 'run/3', model: 'large', reasoning: 'medium', status: 'succeeded', replySeq: 9, createdAt: 1000,
  inputTokens: 3702, outputTokens: 1701, totalTokens: 5403, durationMs: 1620, firstTokenMs: 102,
  context, contextWindow: 8000, rounds: [request(1, 400), request(2, 900), request(3, 600)],
  tools: [{ name: 'web_search', durationMs: 123, status: 'done' }, { name: 'web_search', status: 'failed' }],
  sources: { memoryEnabled: true, memoryCount: 2, skillCount: 0, historyMessages: 12, historyExcluded: 6, toolCount: 25, attachments: 2 },
}
const older: ConversationRun = {
  ...latest, runId: 'b', model: 'small', replySeq: 4, rounds: undefined, tools: [], totalTokens: null,
}
const detail = {
  ...latest, summary: '资料核对完成', systemPrompt: 'private prompt', apiKey: 'private key',
  rounds: latest.rounds!.map(round => ({
    ...round, thinking: 'private thought', items: [
      { kind: 'instructions', tokens: 120, name: 'private note' },
      { kind: 'toolSchema', tokens: 70, name: 'web_search' },
      { kind: 'user', tokens: round.context.history, name: 'private message', count: 2 },
      { kind: 'toolResult', tokens: 130, name: 'web_search', content: 'private output' },
      { kind: 'input', tokens: 80 },
    ],
  })),
} as const
const captured: RunInsights = {
  ...latest, rounds: [
    { ...request(1, 400), publicSummary: '先查天气',
      items: [{ kind: 'instructions', tokens: 80, body: '最初的应用指令' }],
      response: [{ kind: 'toolCall', name: 'web_search', tokens: 12, body: '{"query":"天气"}' }] },
    { ...request(2, 900), thinkingWithheld: true, thinkingText: 'private reasoning',
      items: [{ kind: 'instructions', tokens: 90, withheld: true, body: 'private prompt' }] },
    { ...request(3, 600), thinkingText: '比对两个来源的日期', thinkingTruncated: true, publicSummary: '摘要备选',
      items: [
        { kind: 'instructions', tokens: 120, body: '根据实况回答\n保留来源', name: 'private note' },
        { kind: 'toolSchema', name: 'web_search', tokens: 70, body: '{"description":"Search forecasts","parameters":{"query":"string"}}' },
        { kind: 'user', tokens: 90, body: '周日的安排' },
        { kind: 'assistant', tokens: 80, body: '上午去公园' },
        { kind: 'input', tokens: 80, body: '适合出门吗？' },
        { kind: 'toolCall', name: 'web_search', tokens: 11, body: '{"query":"周日天气"}' },
        { kind: 'toolResult', name: 'web_search', tokens: 30, body: '上午有雨', truncated: true },
        { kind: 'toolResult', name: 'web_search', tokens: 60, body: 'private result', withheld: true },
      ],
      response: [
        { kind: 'assistant', tokens: 25, body: '带上雨伞。' },
        { kind: 'toolCall', name: 'web_search', tokens: 17, body: '{"query":"降雨概率"}' },
      ] },
  ],
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function setup() {
  const api = vi.fn()
  const view: ViewProps = {
    api, user: { id: 'me', role: 'user', name: 'A', email: '' }, revision: 0, community: false,
    profile: { assistant: '', nickname: '', instructions: '', tone: '', autoMemory: true },
    refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  return { view, room, api, runs: [latest, older], loadMore: vi.fn(async () => {}), more: false, close: vi.fn() }
}

beforeEach(() => {
  approved = false
  touch = false
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: touch && query.includes('coarse'), addEventListener() {}, removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setLocale('zh-CN')
  delete document.documentElement.dataset.theme
})

test('触屏默认展开应用指令和本轮思考，代理可查找请求、模型响应和工具参数', async () => {
  touch = true
  const props = setup()
  props.api.mockResolvedValue(captured)
  const user = userEvent.setup()
  render(<ContextPanel {...props} />)
  const thinking = await screen.findByText('比对两个来源的日期')
  expect(screen.getByRole('dialog').getAttribute('data-presentation')).toBe('sheet')
  expect(tab('内容').getAttribute('aria-selected')).toBe('true')
  expect(thinking.tagName).toBe('PRE')
  expect(screen.getByText(/根据实况回答/).textContent).toBe('根据实况回答\n保留来源')
  expect(document.body.textContent).not.toMatch(/private|摘要备选/)
  expect(screen.getByText('适合出门吗？').tagName).toBe('PRE')
  expect(screen.getByText('带上雨伞。').tagName).toBe('PRE')
  expect(screen.getByText('{"query":"降雨概率"}').tagName).toBe('PRE')
  expect(screen.getAllByText('已截断')).toHaveLength(2)
  expect(screen.getByText('内容受保护')).toBeTruthy()
  const controls = agent.snapshot().filter(entry => !entry.offPage && !['closed', 'more'].includes(entry.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining([
    '上下文视图', '选择请求轮次', '搜索本轮正文或工具名', expect.stringContaining('应用指令'),
    expect.stringContaining('模型思考'), expect.stringContaining('工具定义'), expect.stringContaining('工具调用参数'),
  ]))
  for (const name of [/历史用户消息/, /历史助手消息/, /工具调用参数.*请求/, /工具返回.*请求 #7/]) {
    const trigger = button(name)
    await user.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  }
  for (const body of ['周日的安排', '上午去公园', '{"query":"周日天气"}', '上午有雨']) {
    expect(screen.getByText(body).tagName).toBe('PRE')
  }
  const search = await agent.act({ steps: [{ ref: '搜索本轮正文或工具名', action: 'setValue', args: ['FORECASTS'] }] })
  expect(search.ok, search.error?.message).toBe(true)
  expect(screen.getByText('forecasts', { selector: 'mark' })).toBeTruthy()
  expect(screen.getByText(/parameters/).tagName).toBe('PRE')
  expect(screen.queryByText('带上雨伞。')).toBeNull()
  const field = screen.getByRole('searchbox')
  await user.clear(field)
  await user.type(field, 'private')
  expect(screen.getByText('本轮没有匹配的内容')).toBeTruthy()
})

test('触屏切换语言、主题和用量视图保留轮次，长正文支持换行', async ({ onTestFinished }) => {
  touch = true
  const styles = document.createElement('style')
  styles.textContent = ['../../ui/tokens.css', 'context.css'].map(file => readFileSync(join(import.meta.dirname, file), 'utf8')).join('\n')
  document.head.append(styles)
  onTestFinished(() => styles.remove())
  document.documentElement.dataset.theme = 'dark'
  const props = setup()
  props.api.mockResolvedValue(captured)
  const user = userEvent.setup()
  const panel = render(<ContextPanel {...props} />)
  const thinking = await screen.findByText('比对两个来源的日期')
  const darkBackground = getComputedStyle(document.documentElement).getPropertyValue('--bg')
  expect(getComputedStyle(thinking).whiteSpace).toBe('pre-wrap')
  expect(getComputedStyle(thinking).overflowWrap).toBe('anywhere')
  const choose = await agent.act({ steps: [{ ref: '选择请求轮次', action: 'setValue', args: ['第 1 轮'] }] })
  expect(choose.ok, choose.error?.message).toBe(true)
  expect(screen.getByText('最初的应用指令')).toBeTruthy()
  expect(button(/模型思考摘要/)).toBeTruthy()
  expect(screen.getByText('先查天气')).toBeTruthy()
  expect(screen.queryByText('比对两个来源的日期')).toBeNull()
  setLocale('en')
  document.documentElement.dataset.theme = 'light'
  panel.rerender(<ContextPanel {...props} />)
  expect(getComputedStyle(document.documentElement).getPropertyValue('--bg')).not.toBe(darkBackground)
  expect(button(/Thinking summary/)).toBeTruthy()
  expect(radio('Request 1').getAttribute('aria-checked')).toBe('true')
  radio('Request 1').focus()
  await user.keyboard('{ArrowRight}')
  expect(screen.getByText('Thinking is protected')).toBeTruthy()
  expect(screen.getByText('Protected content')).toBeTruthy()
  expect(document.body.textContent).not.toContain('private')
  await user.click(tab('Usage'))
  expect(screen.getByText('Remaining 6,700')).toBeTruthy()
  await user.click(button('Follow latest request'))
  await user.click(radio(/Tool calls/))
  expect(screen.getByRole('list', { name: 'Request items' }).textContent).toContain('Search the web')
  await user.click(tab('Content'))
  expect(screen.getByText('比对两个来源的日期')).toBeTruthy()
  expect(props.api).toHaveBeenCalledTimes(1)
})

test('进行中的正文会刷新，新轮详情延迟时保留上一轮正文，撤权后立即清空', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const props = setup()
  const current: ModelRound = { ...request(1, 400), status: 'running', thinkingActive: true }
  const live: ConversationRun = { ...latest, status: 'running', rounds: [current] }
  const pending = deferred<RunInsights>()
  props.api.mockResolvedValueOnce({ ...live, rounds: [{ ...current, thinkingText: '开始核对' }] })
    .mockResolvedValueOnce({ ...live, rounds: [{ ...current, thinkingText: '开始核对时间与地点' }] })
    .mockReturnValueOnce(pending.promise)
  const panel = render(<ContextPanel {...props} runs={[live]} />)
  await act(async () => vi.advanceTimersByTimeAsync(0))
  expect(screen.getByText('开始核对')).toBeTruthy()
  await act(async () => vi.advanceTimersByTimeAsync(2000))
  expect(screen.getByText('开始核对时间与地点')).toBeTruthy()
  const next = { ...live, rounds: [request(1, 400), { ...current, index: 2 }] }
  panel.rerender(<ContextPanel {...props} runs={[next]} />)
  expect(screen.getByText('正在读取本轮正文…')).toBeTruthy()
  expect(screen.queryByText('开始核对时间与地点')).toBeNull()
  act(() => radio('第 1 轮').click())
  expect(screen.getByText('开始核对时间与地点')).toBeTruthy()
  await act(async () => pending.reject({ status: 403 }))
  expect(screen.queryByText('开始核对时间与地点')).toBeNull()
  expect(screen.getByRole('alert').textContent).toBe('暂时无法查看这次调用')
  await act(async () => vi.advanceTimersByTimeAsync(5000))
  expect(props.api).toHaveBeenCalledTimes(3)
})

test('旧版只有结构时明确说明正文缺失，忽略未声明的字段和现有个人设定', async () => {
  const props = setup()
  props.view.profile.instructions = 'private current instructions'
  props.api.mockResolvedValue(detail)
  render(<ContextPanel {...props} room={{ ...room, kind: 'topic' }} />)
  await screen.findByText('未记录思考正文')
  expect(screen.getAllByText('未采集正文')).toHaveLength(5)
  expect(screen.getByText('未记录响应正文')).toBeTruthy()
  expect(document.body.textContent).not.toContain('private')
})

test('首屏先显示窗口和逐轮变化，支持跨回复比较与历史图定位，严守受保护的摘要', async () => {
  const props = setup()
  const load = deferred<RunInsights>()
  props.api.mockReturnValueOnce(load.promise).mockResolvedValueOnce(older)
  const user = userEvent.setup()
  render(<ContextPanel {...props} />)
  expect(screen.getByText('12.5%')).toBeTruthy()
  expect(screen.getByText('较上一轮 -300 Token')).toBeTruthy()
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('1000')
  expect(screen.getByText('输入 1,234 · 输出 567')).toBeTruthy()
  expect(screen.getByText('正在读取调用记录…')).toBeTruthy()
  await act(async () => load.resolve({ ...captured, rounds: captured.rounds!.map(round =>
    round.thinkingWithheld ? { ...round, publicSummary: '隐藏的摘要' } : round) }))
  await user.click(radio('第 2 轮'))
  expect(screen.getByText('较上一轮 +500 Token')).toBeTruthy()
  expect(document.body.textContent).not.toMatch(/隐藏的摘要|private/)
  await user.click(radio('第 1 轮'))
  expect(screen.getByText('较上次回复 -200 Token')).toBeTruthy()
  await user.click(tab('历史'))
  await user.click(radio(/#4/))
  await user.click(button(/查看回复 #4/))
  expect(await screen.findByText(/只记录了汇总/)).toBeTruthy()
  expect(props.api).toHaveBeenLastCalledWith('/api/agent/runs/b?content=1')
})

test('内容页按轮切换累计和增量，同步正文、窗口和实际计量，保留搜索且只读取一次', async () => {
  const props = setup()
  const first = { ...captured.rounds![0], inputTokens: null, outputTokens: null }
  props.api.mockResolvedValue({ ...captured, rounds: [first, ...captured.rounds!.slice(1)] })
  const user = userEvent.setup()
  render(<ContextPanel {...props} />)
  await screen.findByText('带上雨伞。')
  const reader = screen.getByRole('region', { name: '本轮详情' })
  expect(within(reader).getByRole('heading', { name: '第 3 轮 · 共 3 轮' })).toBeTruthy()
  expect(within(reader).getByText('输入 1,234 · 输出 567')).toBeTruthy()
  const labels = agent.snapshot().filter(entry => !entry.offPage).map(entry => entry.label)
  expect(labels).toEqual(expect.arrayContaining(['增长视图', '选择请求轮次', '选择历史回复']))
  expect(radio('第 3 轮').textContent).toContain('1,000')
  const mode = await agent.act({ steps: [{ ref: '增长视图', action: 'setValue', args: ['增量'] }] })
  expect(mode.ok, mode.error?.message).toBe(true)
  expect(radio('第 3 轮').textContent).toContain('-300')
  expect(radio('第 2 轮').textContent).toContain('+500')
  await user.type(screen.getByRole('searchbox'), '天气')
  reader.scrollTop = 180
  await user.click(radio('第 1 轮'))
  expect(within(reader).getByRole('heading', { name: '第 1 轮 · 共 3 轮' })).toBeTruthy()
  expect(reader.scrollTop).toBe(0)
  expect(within(reader).getByText('未提供')).toBeTruthy()
  expect(within(reader).getByRole('searchbox')).toHaveProperty('value', '天气')
  expect(within(reader).getAllByText('天气', { selector: 'mark' })).toHaveLength(2)
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('800')
  expect(screen.getByText('较上次回复 -200 Token')).toBeTruthy()
  await user.click(radio('累计'))
  expect(radio('第 1 轮').textContent).toContain('800')
  expect(props.api).toHaveBeenCalledOnce()
})

test('历史回复条按时间排列，键盘只在确认时加载，代理切回最新后仍可定位', async () => {
  const props = setup()
  const locate = vi.fn()
  const previous = deferred<RunInsights>()
  props.api.mockResolvedValueOnce(captured).mockReturnValueOnce(previous.promise).mockResolvedValueOnce(captured)
  const user = userEvent.setup()
  render(<ContextPanel {...props} locate={locate} />)
  await screen.findByText('带上雨伞。')
  const replies = screen.getByRole('radiogroup', { name: '选择历史回复' })
  const [past, last] = within(replies).getAllByRole('radio')
  expect(past.textContent).toContain('#4')
  expect(last.textContent).toContain('#9')
  expect(last.getAttribute('aria-checked')).toBe('true')
  expect([past, last].filter(item => item.tabIndex === 0)).toHaveLength(1)
  last.focus()
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement).toBe(past)
  await user.keyboard('{ArrowRight} ')
  expect(document.activeElement).toBe(last)
  expect(props.api).toHaveBeenCalledOnce()
  await user.keyboard('{ArrowLeft}{Enter}')
  expect(past.getAttribute('aria-checked')).toBe('true')
  expect(screen.queryByText('带上雨伞。')).toBeNull()
  expect(screen.queryByRole('radiogroup', { name: '选择请求轮次' })).toBeNull()
  expect(screen.getByText('正在读取调用记录…')).toBeTruthy()
  await act(async () => previous.resolve(older))
  expect(screen.getByText(/只记录了汇总/)).toBeTruthy()
  const choose = await agent.act({ steps: [{ ref: '选择历史回复', action: 'setValue', args: ['#9'] }] })
  expect(choose.ok, choose.error?.message).toBe(true)
  await screen.findByText('带上雨伞。')
  expect(last.getAttribute('aria-checked')).toBe('true')
  await user.click(button('在对话中定位回复 #9'))
  expect(locate).toHaveBeenCalledWith(9)
  expect(props.api.mock.calls).toEqual([
    ['/api/agent/runs/run%2F3?content=1'], ['/api/agent/runs/b?content=1'], ['/api/agent/runs/run%2F3?content=1'],
  ])
})

test('小用量、未知窗口和超过窗口的旧记录保留数值与可信边界', () => {
  const small = { ...older, contextWindow: 2_000_000 }
  const panel = render(<RunReport run={small} />)
  expect(screen.getByText('<0.1%')).toBeTruthy()
  panel.rerender(<RunReport run={{ ...small, contextWindow: 0 }} />)
  expect(screen.queryByRole('meter')).toBeNull()
  expect(screen.getByText('窗口大小未知')).toBeTruthy()
  panel.rerender(<RunReport run={{ ...small, contextWindow: 800 }} />)
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('800')
  expect(screen.getByText('125%')).toBeTruthy()
  expect(screen.getByText('超过窗口 200')).toBeTruthy()
})

test('对话栏可直接查看估算与窗口，未知窗口只报用量，重试与检查分别可达', async () => {
  const open = vi.fn()
  const retry = vi.fn()
  const page = render(<ConversationBar latest={latest} open={open} retry={retry} error={false} loading={false} />)
  const trigger = button('上下文管理')
  expect(trigger.textContent).toContain('≈ 12.5%')
  expect(trigger.getAttribute('aria-description')).toContain('1,000 / 8,000 Token')
  const result = await agent.act({ steps: [{ ref: '上下文管理', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(open).toHaveBeenCalledOnce()
  page.rerender(<ConversationBar latest={{ ...older, contextWindow: 0 }} open={open} retry={retry} error loading={false} />)
  expect(trigger.textContent).toContain('≈ 1,000 Token')
  expect(trigger.textContent).not.toContain('%')
  await userEvent.setup().click(button('重新读取调用'))
  expect(retry).toHaveBeenCalledOnce()
})

test('长历史可整组展开，搜索可直接定位折叠条目', async () => {
  const rows = Array.from({ length: 6 }, (_, i) => ({ kind: 'user' as const, tokens: 10, body: '第' + i + '条历史' }))
  render(<RunReport run={{ ...latest, rounds: [{ ...request(1, 60), items: rows }] }} />)
  const user = userEvent.setup()
  const group = button(/带入的历史消息/)
  expect(group.getAttribute('aria-expanded')).toBe('false')
  await user.click(group)
  expect(screen.getAllByRole('button', { name: /历史用户消息/ })).toHaveLength(6)
  await user.click(group)
  await user.type(screen.getByRole('searchbox'), '第5条')
  expect(screen.getByText('第5条', { selector: 'mark' })).toBeTruthy()
  expect(screen.queryByText('第4条历史')).toBeNull()
})

test('上次调用也按需请求正文，可展开工具定义，选择轮次后查看用量', async () => {
  const props = setup()
  props.api.mockResolvedValue(captured)
  const user = userEvent.setup()
  render(<RunHistory api={props.api} selected={latest.runId} select={vi.fn()}
    runs={[{ runId: latest.runId, createdAt: latest.createdAt, status: 'sent' }]} />)
  await screen.findByText('比对两个来源的日期')
  expect(props.api.mock.calls).toEqual([['/api/agent/runs/run%2F3?content=1']])
  await user.click(button(/工具定义.*web_search/))
  expect(screen.getByText(/parameters/).tagName).toBe('PRE')
  await user.click(radio('第 1 轮'))
  expect(screen.getByText('{"query":"天气"}')).toBeTruthy()
  await user.click(tab('用量'))
  expect(screen.getByText('剩余 7,200')).toBeTruthy()
})

test('窗口快照、分轮计量和结构筛选支持键盘和代理，只展示结构元数据', async () => {
  touch = true
  const props = setup()
  props.api.mockResolvedValue(detail)
  const user = userEvent.setup()
  const panel = render(<ContextPanel {...props} />)
  await waitFor(() => expect(screen.getByRole('dialog').getAttribute('data-presentation')).toBe('sheet'))
  await user.click(tab('用量'))
  await screen.findByText('结构浏览器')
  expect(props.api.mock.calls).toEqual([['/api/agent/runs/run%2F3?content=1']])
  expect(screen.getByText('剩余 7,000')).toBeTruthy()
  expect(screen.getByText('5,403')).toBeTruthy()
  expect(screen.getByText('511')).toBeTruthy()
  expect(screen.getByText(/37.*毫秒/)).toBeTruthy()
  expect(screen.getByText('带入记忆')).toBeTruthy()
  expect(document.body.textContent).not.toContain('private')
  const controls = agent.snapshot().filter(entry => !entry.offPage && !['closed', 'more'].includes(entry.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining([
    '上下文视图', '增长视图', '选择请求轮次', '按类别筛选', '结构排序', '较早一次', '较新一次',
  ]))
  const result = await agent.act({ steps: [
    { ref: '增长视图', action: 'setValue', args: ['增量'] },
    { ref: '结构排序', action: 'setValue', args: ['大小'] },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByText('+500')).toBeTruthy()
  expect(screen.getByText('-300')).toBeTruthy()
  expect(screen.getAllByRole('listitem')[0].textContent).toContain('用户消息')
  await user.click(radio(/工具返回/))
  const list = screen.getByRole('list', { name: '请求结构' })
  expect(within(list).getAllByRole('listitem')).toHaveLength(1)
  expect(list.textContent).toContain('搜索网页')
  await user.click(radio(/第 1 轮/))
  expect(screen.getByText('剩余 7,200')).toBeTruthy()
  await user.keyboard('{ArrowRight}')
  expect(screen.getByText('剩余 6,700')).toBeTruthy()
  await user.click(button('跟随最新一轮'))
  expect(screen.getByText('剩余 7,000')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(props.close).toHaveBeenCalledOnce()
  panel.unmount()
})

test('切换历史和房间后丢弃慢响应，拒绝错配并可重试，群聊和非本人没有管理入口', async () => {
  const props = setup()
  const slow = deferred<RunInsights>()
  const next = deferred<RunInsights>()
  props.api.mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise)
    .mockResolvedValueOnce({ ...detail, runId: 'other' }).mockResolvedValueOnce({ ...older, summary: '旧记录' })
  const user = userEvent.setup()
  const panel = render(<ContextPanel {...props} />)
  await user.click(button('较早一次'))
  await act(async () => slow.resolve({ ...latest, summary: '迟到结果' }))
  expect(screen.queryByText('迟到结果')).toBeNull()
  panel.rerender(<ContextPanel {...props} room={{ ...room, id: 'group', kind: 'group' }} initialRunId={older.runId} />)
  await screen.findByText('暂时无法查看这次调用')
  await act(async () => next.resolve({ ...older, summary: '其他房间' }))
  expect(screen.queryByText(/其他房间|资料核对完成/)).toBeNull()
  expect(screen.queryByRole('tab', { name: '管理' })).toBeNull()
  expect(screen.queryByRole('tab', { name: '内容' })).toBeNull()
  expect(screen.queryByRole('radiogroup', { name: '选择历史回复' })).toBeNull()
  await user.click(button('重试'))
  await screen.findByText('旧记录')
  expect(screen.getByText(/只记录了汇总/)).toBeTruthy()
  panel.rerender(<ContextPanel {...props} room={{ ...room, ownerId: 'other', kind: 'topic' }} runs={[]} />)
  expect(screen.queryByRole('tab', { name: '管理' })).toBeNull()
  expect(screen.queryByText('旧记录')).toBeNull()
})

test('固定最新一轮后新增请求仍保留选择，结束与撤权优先于迟到的详情', async () => {
  const props = setup()
  const running: ConversationRun = {
    ...latest, status: 'running', rounds: [request(1, 400), { ...request(2, 900), toolNames: ['web_search', 'read_webpage'] }],
    tools: [{ name: 'web_search', round: 2, status: 'done' }],
  }
  const updating = deferred<RunInsights>()
  props.api.mockResolvedValueOnce(running).mockReturnValueOnce(updating.promise).mockResolvedValueOnce(detail)
  const user = userEvent.setup()
  const panel = render(<ContextPanel {...props} runs={[running]} />)
  await user.click(tab('用量'))
  await screen.findByText('可用工具 · 搜索网页、阅读网页')
  expect(screen.getByText('本轮调用 · 搜索网页')).toBeTruthy()
  await user.click(radio(/第 2 轮/))
  const next = { ...running, rounds: [...running.rounds!, request(3, 600)] }
  panel.rerender(<ContextPanel {...props} runs={[next]} />)
  expect(radio(/第 2 轮/).getAttribute('aria-checked')).toBe('true')
  await user.click(button('跟随最新一轮'))
  expect(radio(/第 3 轮/).getAttribute('aria-checked')).toBe('true')
  panel.rerender(<ContextPanel {...props} runs={[latest]} />)
  await screen.findByText('资料核对完成')
  await act(async () => updating.resolve({ ...next, summary: '过期记录' }))
  expect(screen.queryByText('过期记录')).toBeNull()
  panel.rerender(<ContextPanel {...props} runs={[]} />)
  expect(screen.queryByText('资料核对完成')).toBeNull()
  expect(props.api).toHaveBeenCalledTimes(3)
})

test('英文热点按工具聚合重复调用、标注未知计量，可筛选、补页和切换历史', async () => {
  setLocale('en')
  const props = setup()
  props.api.mockResolvedValueOnce(older).mockResolvedValueOnce(detail)
  props.loadMore.mockRejectedValueOnce(new Error('private response'))
  const user = userEvent.setup()
  render(<ContextPanel {...props} more initialRunId="b" />)
  await screen.findByText(/Only a summary/)
  await user.click(tab('Hotspots'))
  expect(button('View runs using Search the web').textContent).toContain('Calls 2 · unmetered 1')
  expect(button('View runs for model small').textContent).toContain('Unavailable')
  await user.click(button('View runs using Search the web'))
  expect(screen.queryByText(/#4 · small/)).toBeNull()
  await user.click(button('Load earlier runs'))
  await screen.findByText(/Could not load history/)
  await user.click(button('Load earlier runs'))
  expect(props.loadMore).toHaveBeenCalledTimes(2)
  await user.click(button('Clear filter'))
  expect(button(/#4 · small/)).toBeTruthy()
  await user.click(button(/#9 · large/))
  expect(tab('Content').getAttribute('aria-selected')).toBe('true')
  await user.click(tab('Usage'))
  await screen.findByText('Context items')
  expect(props.api.mock.calls).toEqual([['/api/agent/runs/b?content=1'], ['/api/agent/runs/run%2F3?content=1']])
})

test('管理页懒加载、保存上限和记忆开关，重设与恢复各自确认并提交最新版本', async () => {
  const props = setup()
  const changed = { ...policy, historyLimit: 0, memoryEnabled: false, version: 1 }
  props.api.mockResolvedValueOnce(policy).mockResolvedValueOnce(changed)
    .mockResolvedValueOnce({ ...changed, afterSeq: 19, version: 2 }).mockResolvedValueOnce({ ...changed, version: 3 })
  const user = userEvent.setup()
  render(<ContextPanel {...props} room={{ ...room, kind: 'topic' }} runs={[]} />)
  expect(props.api).not.toHaveBeenCalled()
  await user.click(tab('用量'))
  await user.keyboard('{End}{Enter}')
  const toggle = await screen.findByRole('switch', { name: '个人记忆召回与写入' })
  expect(props.api.mock.calls).toEqual([['/api/conversations/chat%2F1/context']])
  expect(radio('48').getAttribute('aria-checked')).toBe('true')
  toggle.focus()
  await user.keyboard(' ')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  await user.click(radio('0'))
  await user.click(tab('历史'))
  await user.click(tab('管理'))
  expect(radio('0').getAttribute('aria-checked')).toBe('true')
  await user.click(button('保存设置'))
  await screen.findByText(/已保存/)
  await user.click(button('从这里重新开始'))
  await user.click(button('取消'))
  expect(props.api).toHaveBeenCalledTimes(2)
  const restart = { steps: [{ ref: '从这里重新开始', action: 'press', args: ['确认重新开始'] }] }
  expect((await agent.act(restart)).ok).toBe(false)
  expect(props.api).toHaveBeenCalledTimes(2)
  approved = true
  const response = await agent.act(restart)
  expect(response.ok, response.error?.message).toBe(true)
  await screen.findByText(/第 19 条消息之后/)
  await user.click(button('恢复旧历史'))
  await user.click(button('确认恢复'))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复旧历史' })).toBeNull())
  for (const [version, boundary] of ['keep', 'restart', 'restore'].entries()) {
    const [path, init] = props.api.mock.calls[version + 1]
    expect(path).toBe('/api/conversations/chat%2F1/context')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ version, historyLimit: 0, memoryEnabled: false, boundary })
  }
})

test('读取错误可重试，保存冲突阻止覆盖，重新读取服务端版本', async () => {
  const props = setup()
  const pending = deferred<ContextPolicy>()
  props.api.mockRejectedValueOnce(new Error('private network error')).mockResolvedValueOnce(policy)
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...policy, version: 8, historyLimit: 6 })
  const user = userEvent.setup()
  render(<ContextPanel {...props} runs={[]} />)
  await user.click(tab('管理'))
  await screen.findByText('暂时无法读取上下文设置')
  await user.click(button('重试'))
  await user.click(await screen.findByRole('radio', { name: '12' }))
  await user.click(button('保存设置'))
  await screen.findByText('正在保存…')
  await act(async () => pending.reject({ status: 409, message: 'private conflict' }))
  await screen.findByText(/设置已在其他地方更新/)
  expect(button('保存设置')).toHaveProperty('disabled', true)
  expect(screen.queryByText(/private/)).toBeNull()
  await user.click(button('重新读取'))
  expect((await screen.findByRole('radio', { name: '6' })).getAttribute('aria-checked')).toBe('true')
})

test('从原有调用详情展开分轮结构，收起后保留本轮窗口汇总', async () => {
  const user = userEvent.setup()
  render(<RunReport run={latest} />)
  expect(screen.getByText('这次调用未采集正文。')).toBeTruthy()
  expect(screen.queryByText('上下文增长')).toBeNull()
  await user.click(button(/分轮详情/))
  expect(screen.getByText('上下文增长')).toBeTruthy()
  await user.click(radio(/第 1 轮/))
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('800')
  await user.click(button(/分轮详情/))
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('1000')
})
