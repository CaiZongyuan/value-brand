// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { Message } from '../../contracts'
import type { ActivityPreferences, ModelRound, RunInsights } from '../../contracts/agent'
import { setLocale } from '../../ui/i18n'
import { duration } from '../format'
import Activity from './index'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.getAnimations = () => []
Element.prototype.checkVisibility = () => true
Element.prototype.scrollIntoView = () => {}
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const agent = createAgent()
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
})

const preferences: ActivityPreferences = { thinking: 'open', tools: 'open', context: true, motion: true }
const message: Message = {
  id: 'reply', conversationId: 'room', runId: 'a', seq: 4, version: 1, createdAt: 100, mentions: [],
  sender: { id: 'assistant', name: 'Vivian', kind: 'agent' }, status: 'sent', text: 'Answer',
}
const context = { history: 120, instructions: 25, input: 40, tools: 15 }
const round: ModelRound = {
  index: 1, status: 'done', offsetMs: 0, durationMs: 1500, thinkingMs: 550,
  inputTokens: null, outputTokens: null, context, toolNames: ['web_search'],
}
const run: RunInsights = {
  runId: 'a', model: 'model', reasoning: 'high', status: 'succeeded', contextWindow: 1000, context,
  inputTokens: null, outputTokens: null, totalTokens: null, firstTokenMs: 900, durationMs: 4100,
  sources: { historyMessages: 2, historyExcluded: 1, attachments: 1, memoryCount: 3, toolCount: 5 },
  rounds: [{ ...round, index: 2, thinkingMs: 150, offsetMs: 2600, publicSummary: '核对了出发日期。' }, round],
  tools: [
    { name: 'web_search', status: 'done', offsetMs: 1800, round: 1, resultCount: 0, inputBytes: 0, outputBytes: 97 },
    { name: 'web_search', status: 'done', offsetMs: 1500, durationMs: 250, resultCount: 3, round: 1,
      inputBytes: 40, outputBytes: 1536, domains: ['example.org'] },
  ],
}

test('UI SDK exposes unique controls and can operate the two disclosures and context link', async () => {
  const inspect = vi.fn()
  render(<Activity message={message} run={run} preferences={preferences} openContext={inspect} />)
  const controls = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  const labels = ['思考内容与处理过程 · 消息 4', '工具调用 · 消息 4', '上下文 约 20% · 消息 4']
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining(labels))
  const result = await agent.act({ steps: [
    { ref: labels[0], action: 'setOpen', args: [false] },
    { ref: labels[1], action: 'setOpen', args: [false] },
    { ref: labels[2], action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('list')).toBeNull()
})

test('orders repeated calls, preserves zeros and renders only approved public data', () => {
  const privateRun = {
    ...run, summary: 'private-run', signature: 'private-signature',
    rounds: run.rounds!.map(item => ({ ...item, thinking: 'private-reasoning',
      items: [{ kind: 'input' as const, tokens: 1, name: 'private-input' }] })),
    tools: run.tools.map(item => ({ ...item, args: 'private-args', output: 'private-output',
      domains: [...item.domains ?? [], 'https://private-host.test/?id=1', 'a.test/private-file'] })),
  }
  const { container } = render(<Activity message={message} run={privateRun} preferences={preferences} />)
  expect(container.innerHTML).not.toContain('private-')
  expect(screen.getByText('核对了出发日期。')).toBeTruthy()
  expect(screen.getByText('思考 ' + duration(700))).toBeTruthy()
  expect(screen.getByText(/2 条历史消息、1 个附件、3 条记忆/)).toBeTruthy()
  const rounds = within(screen.getByRole('list', { name: '模型请求顺序' })).getAllByRole('listitem')
  expect(rounds[0].textContent).toContain('第 1 轮')
  expect(rounds[0].textContent).toContain('返回 3 条结果')
  const tools = within(screen.getByRole('list', { name: '工具执行顺序' })).getAllByRole('listitem')
  expect(tools[0].textContent).toContain('1 · 搜索网页')
  expect(tools[0].textContent).toContain('用时 ' + duration(250))
  expect(tools[0].textContent).toContain('example.org')
  expect(tools[0].textContent).toContain('输出 1.5 KiB')
  expect(tools[1].textContent).toContain('结果 0')
  expect(tools[1].textContent).toContain('请求 0 B')
})

test('shows verbatim thinking before metrics, labels summary-only rounds and lets readers fold each round', async () => {
  const text = '  先核对日期。\n\n<img src="private">  ' + '行程'.repeat(3000)
  const record = { ...run, rounds: [
    { ...round, index: 2, thinkingText: ' ', publicSummary: '确认了目的地。' },
    { ...round, thinkingText: text, thinkingTruncated: true, publicSummary: '重复摘要' },
  ] }
  const page = render(<Activity message={message} run={record} preferences={preferences} />)
  const list = screen.getByRole('list', { name: '模型请求顺序' })
  const [first, second] = within(list).getAllByRole('listitem')
  expect(first.textContent).toContain(text)
  expect(first.querySelector('img')).toBeNull()
  expect(first.textContent).not.toContain('重复摘要')
  expect(first.textContent!.indexOf(text)).toBeLessThan(first.textContent!.indexOf('用时'))
  expect(within(first).getByText('思考内容已截断。')).toBeTruthy()
  expect(within(second).getByText('模型公开摘要')).toBeTruthy()
  expect(second.textContent).toContain('确认了目的地。')
  const result = await agent.act({ steps: [{ ref: '第 1 轮思考内容 · 消息 4', action: 'setOpen', args: [false] }] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(first.textContent).not.toContain(text)
  expect(second.textContent).toContain('确认了目的地。')
  page.rerender(<Activity message={message} run={record} preferences={{ ...preferences, thinking: 'hidden' }} />)
  expect(page.container.textContent).not.toMatch(/核对日期|目的地|重复摘要/)
})

test('distinguishes protected, timing-only and empty rounds without exposing withheld fields', () => {
  setLocale('en')
  const record = { ...run, rounds: [
    { ...round, thinkingWithheld: true, thinkingText: 'private-text', publicSummary: 'private-summary' },
    { ...round, index: 2 },
    { ...round, index: 3, thinkingMs: undefined },
  ] }
  const page = render(<Activity message={message} run={record} preferences={preferences} />)
  expect(page.container.innerHTML).not.toContain('private-')
  expect(screen.getByText('Thinking content is protected.')).toBeTruthy()
  expect(screen.getByText('Only the thinking time was recorded.')).toBeTruthy()
  expect(screen.getByText('No visible thinking content for this round.')).toBeTruthy()
})

test('streams a compact preview, follows new text until the reader scrolls up and respects manual collapse', async () => {
  const user = userEvent.setup()
  const folded = { ...preferences, thinking: 'folded', motion: false } as const
  const streaming = { ...message, text: '', status: 'streaming' } as const
  function renderRun(thinkingText: string, thinkingWithheld = false) {
    const running: RunInsights = { ...run, status: 'running', tools: [], rounds: [
      { ...round, status: 'running', thinkingActive: true, thinkingText, thinkingWithheld },
    ] }
    return <Activity message={streaming} preferences={folded} run={running} />
  }
  const page = render(renderRun('第一段'))
  const trigger = screen.getByRole('button', { name: /思考内容与处理过程/ })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.getByText('第一段')).toBeTruthy()
  page.rerender(renderRun('受保护的预览', true))
  expect(page.container.innerHTML).not.toContain('受保护的预览')
  page.rerender(renderRun('第一段和第二段'))
  await user.click(trigger)
  const panel = document.getElementById(trigger.getAttribute('aria-controls')!)!
  Object.defineProperties(panel, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } })
  page.rerender(renderRun('又一段'))
  expect(within(panel).getByText('又一段')).toBeTruthy()
  expect(panel.scrollTop).toBe(400)
  panel.scrollTop = 50
  panel.dispatchEvent(new Event('scroll'))
  page.rerender(renderRun('继续生成'))
  expect(panel.scrollTop).toBe(50)
  expect(document.activeElement).toBe(trigger)
  expect(page.container.querySelector('[data-motion]')).toBeNull()
  await user.click(trigger)
  page.rerender(renderRun('手动收起后'))
  expect(screen.queryByText('手动收起后')).toBeNull()
})

test('space and enter toggle independently, with focus and scroll preserved through streaming and completion', async () => {
  const user = userEvent.setup()
  const folded = { ...preferences, thinking: 'folded', tools: 'folded' } as const
  const streaming = { ...message, text: '', status: 'streaming' } as const
  const running: RunInsights = { ...run, status: 'running', rounds: [{ ...round, status: 'running', thinkingActive: true }] }
  const page = render(<Activity message={streaming} preferences={folded} run={running} />)
  expect(screen.getByText('正在思考')).toBeTruthy()
  const thinking = screen.getByRole('button', { name: /思考内容与处理过程/ })
  const tools = screen.getByRole('button', { name: /工具调用/ })
  await user.tab()
  expect(document.activeElement).toBe(thinking)
  await user.keyboard(' ')
  expect(thinking.getAttribute('aria-expanded')).toBe('true')
  expect(tools.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(thinking)
  await user.tab()
  await user.tab()
  expect(document.activeElement).toBe(tools)
  await user.keyboard('{Enter}')
  const panel = document.getElementById(tools.getAttribute('aria-controls')!)!
  panel.scrollTop = 58
  await user.tab()
  const items = within(panel).getAllByRole('listitem')
  expect(document.activeElement).toBe(items[0])
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(items[1])
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(items[0])
  page.rerender(<Activity message={{ ...streaming, text: 'Draft' }} run={{ ...run, status: 'running' }} preferences={folded} />)
  expect(screen.getByText('正在回复')).toBeTruthy()
  page.rerender(<Activity message={message} run={run} preferences={{ ...folded, motion: false }} />)
  expect(panel.isConnected).toBe(true)
  expect(panel.scrollTop).toBe(58)
  expect(document.activeElement).toBe(items[0])
  expect(thinking.getAttribute('aria-expanded')).toBe('true')
  expect(page.container.querySelector('[data-motion]')).toBeNull()
  page.rerender(<Activity message={{ ...message, runId: 'b' }} run={run} preferences={folded} />)
  expect(screen.getByText('暂无过程记录')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /工具调用/ })).toBeNull()
  page.rerender(<Activity message={{ ...message, runId: 'b' }} run={{ ...run, runId: 'b' }} preferences={folded} />)
  expect(screen.getByRole('button', { name: /思考内容与处理过程/ }).getAttribute('aria-expanded')).toBe('false')
})

test('applies preferences independently and falls back to public legacy fields in both languages', () => {
  const legacy = { ...run, rounds: undefined, sources: undefined, summary: 'legacy text' }
  const page = render(<Activity message={message} run={legacy} preferences={{ ...preferences, tools: 'hidden' }} />)
  expect(screen.getByText('旧版记录未保存思考正文。')).toBeTruthy()
  expect(screen.queryByText(/legacy text|工具调用|搜索网页|思考用时|模型公开摘要/)).toBeNull()
  expect(screen.getByText('首字 ' + duration(900))).toBeTruthy()
  expect(screen.getByText('总用时 ' + duration(4100))).toBeTruthy()
  setLocale('en')
  const hidden = { ...preferences, thinking: 'hidden', context: false } as const
  page.rerender(<Activity message={message} preferences={hidden} run={run} openContext={vi.fn()} />)
  expect(screen.getByText('2 tool calls')).toBeTruthy()
  expect(screen.getByText('1 · Search the web')).toBeTruthy()
  expect(screen.queryByText(/Public model summary|核对|Context/)).toBeNull()
  page.rerender(<Activity message={message} preferences={{ ...hidden, tools: 'hidden' }} run={run} />)
  expect(page.container.childElementCount).toBe(0)
  page.rerender(<Activity message={message} preferences={preferences} />)
  expect(screen.getByText('No activity recorded')).toBeTruthy()
})

test('keeps the reader’s choice if completion reaches chat before the run record', async () => {
  const user = userEvent.setup()
  const folded = { ...preferences, thinking: 'folded' } as const
  const page = render(<Activity message={{ ...message, status: 'streaming' }} preferences={folded} />)
  await user.click(screen.getByRole('button', { name: /思考内容与处理过程/ }))
  page.rerender(<Activity message={message} preferences={folded} />)
  expect(screen.getByText('暂无过程记录')).toBeTruthy()
  page.rerender(<Activity message={message} preferences={folded} run={run} />)
  expect(screen.getByRole('button', { name: /思考内容与处理过程/ }).getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('核对了出发日期。')).toBeTruthy()
})

test('handles delayed tool metrics and terminal snapshots without restarting stale progress', () => {
  const streaming: Message = { ...message, text: '', status: 'streaming', toolSteps: [
    { name: 'web_search', status: 'done' }, { name: 'web_search', status: 'running' },
  ] }
  const delayed: RunInsights = { ...run, status: 'running', rounds: undefined,
    tools: [{ name: 'web_search', status: 'running', inputBytes: 20 }] }
  const page = render(<Activity message={streaming} run={delayed} preferences={preferences} />)
  expect(screen.getByText('正在使用工具')).toBeTruthy()
  expect(screen.getByText('请求 20 B')).toBeTruthy()
  expect(screen.getAllByText('进行中')).toHaveLength(1)
  page.rerender(<Activity message={{ ...streaming, status: 'stopped' }} run={delayed} preferences={preferences} />)
  expect(screen.getAllByText('已停止')).toHaveLength(2)
  expect(screen.queryByText('进行中')).toBeNull()
  page.rerender(<Activity message={{ ...message, status: 'failed', toolSteps: [{ name: 'web_search', status: 'failed' }] }}
    preferences={preferences} />)
  expect(screen.getByText('回复失败')).toBeTruthy()
  expect(screen.getByText('1 次失败')).toBeTruthy()
  expect(screen.queryByText('进行中')).toBeNull()
})

test('折叠时概览摘要和工具结果，按需查询同轮同名工具，撤回权限后隐藏明细', async () => {
  const api = vi.fn().mockResolvedValue({ ...run, rounds: [
    { ...round, response: [
      { kind: 'toolCall', name: 'web_search', tokens: 10, body: '{"query":"搜索周六"}' },
      { kind: 'toolCall', name: 'web_search', tokens: 10, body: '搜索周日' },
    ] },
    { ...round, index: 2, items: [
      { kind: 'toolResult', name: 'web_search', tokens: 8, body: '旧一轮返回' },
      { kind: 'toolCall', name: 'web_search', tokens: 10, body: '搜索周日' },
      { kind: 'toolResult', name: 'web_search', tokens: 7, body: '周六有雨', truncated: true },
      { kind: 'toolResult', name: 'web_search', tokens: 5, body: '隐藏返回', withheld: true },
      { kind: 'toolResult', name: 'other', tokens: 2, body: '另一个工具' },
    ] },
  ] })
  const folded = { ...preferences, thinking: 'folded', tools: 'folded' } as const
  const page = render(<Activity api={api} message={message} run={run} preferences={folded} />)
  expect(screen.getByText('核对了出发日期。')).toBeTruthy()
  expect(screen.getByText('3 条结果')).toBeTruthy()
  expect(screen.getByText('搜索网页')).toBeTruthy()
  expect((await agent.act({ steps: [{ ref: '工具调用 · 消息 4', action: 'setOpen', args: [true] }] })).ok).toBe(true)
  expect(api).not.toHaveBeenCalled()
  const choices = agent.snapshot().filter(entry => !entry.offPage && entry.label?.startsWith('本轮同名工具的参数与结果'))
  expect(choices).toHaveLength(1)
  const result = await agent.act({ steps: [{ ref: choices[0].ref, action: 'setOpen', args: [true] }] })
  expect(result.ok, result.error?.message).toBe(true)
  await screen.findByText('周六有雨')
  expect(api.mock.calls).toEqual([['/api/agent/runs/a?content=1']])
  expect(screen.getByText(/搜索周六/).textContent).toBe('{\n  "query": "搜索周六"\n}')
  expect(screen.getByText('搜索周日')).toBeTruthy()
  expect(screen.getByText('内容受保护')).toBeTruthy()
  expect(screen.getByText('已截断')).toBeTruthy()
  expect(page.container.textContent).not.toMatch(/隐藏返回|旧一轮返回|另一个工具/)
  page.rerender(<Activity message={message} run={run} preferences={folded} />)
  expect(page.container.textContent).not.toMatch(/周六有雨|搜索周日|参数与结果/)
})
