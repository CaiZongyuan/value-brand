// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Conversation, ViewProps } from '../../contracts'
import type { ContextPolicy, ConversationRun, ModelRound, RunInsights } from '../../contracts/agent'
import { setLocale } from '../../ui/i18n'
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
  vi.unstubAllGlobals()
  setLocale('zh-CN')
})

test('窗口快照、分轮计量和结构筛选支持键盘和代理，只展示结构元数据', async () => {
  touch = true
  const props = setup()
  props.api.mockResolvedValue(detail)
  const user = userEvent.setup()
  const panel = render(<ContextPanel {...props} />)
  await waitFor(() => expect(screen.getByRole('dialog').getAttribute('data-presentation')).toBe('sheet'))
  await screen.findByText('结构浏览器')
  expect(props.api.mock.calls).toEqual([['/api/agent/runs/run%2F3']])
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
  panel.rerender(<ContextPanel {...props} room={{ ...room, id: 'group', kind: 'group' }} runs={[older]} />)
  await screen.findByText('暂时无法查看这次调用')
  await act(async () => next.resolve({ ...older, summary: '其他房间' }))
  expect(screen.queryByText(/其他房间|资料核对完成/)).toBeNull()
  expect(screen.queryByRole('tab', { name: '管理' })).toBeNull()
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
  await screen.findByText('Context items')
  expect(props.api.mock.calls).toEqual([['/api/agent/runs/b'], ['/api/agent/runs/run%2F3']])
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
  expect(screen.queryByText('上下文增长')).toBeNull()
  await user.click(button(/分轮详情/))
  expect(screen.getByText('上下文增长')).toBeTruthy()
  await user.click(radio(/第 1 轮/))
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('800')
  await user.click(button(/分轮详情/))
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('1000')
})
