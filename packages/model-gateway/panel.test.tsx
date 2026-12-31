// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { ModelAccounts } from '../../modules/community/ModelAccounts.tsx'
import type { ViewProps } from '../contracts/index.ts'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
Element.prototype.getClientRects = () => [] as unknown as DOMRectList
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover]{display:block!important}' }))
afterEach(cleanup)

function panel() {
  const report = {
    mode: 'direct', period: '2027-01', models: [{ id: 'a', label: 'One · same' }, { id: 'b', label: 'Two · same' }], accounts: [],
    direct: { version: 2, defaultModel: 'a', channels: [] },
    pendingCalls: [{ attemptId: 'request-1', channel: 'One', upstream: 'same', subject: 'alice', startedAt: Date.now(),
      reserved: 40, reservedMicros: 60, hasResult: false }],
  }
  const post = vi.fn(async (_path: string, _body: object) => ({}))
  const view: ViewProps = {
    async api<T>(path: string, init?: RequestInit) {
      return (init ? await post(path, JSON.parse(String(init.body))) : report) as T
    },
    user: { id: 'admin', role: 'admin', name: 'Lin', email: 'lin@example.test' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    community: false, revision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  const agent = createAgent({ allow: step => !step.confirm })
  render(<ModelAccounts view={view} />)
  return { post, agent, view }
}

test('names the direct channel controls, hides its secret and requires a person before saving', async () => {
  const { post, agent, view } = panel()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '新增渠道' }))
  expect(agent.snapshot().map(entry => entry.label)).toEqual(expect.arrayContaining(['服务地址', '上游密钥', '渠道名称', '启用渠道']))
  const save = screen.getByRole('button', { name: '保存渠道' })
  expect(save.hasAttribute('disabled') || save.getAttribute('aria-disabled') === 'true').toBe(true)
  const toggle = screen.getByRole('checkbox', { name: '启用渠道' })
  toggle.focus()
  await user.keyboard(' ')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  const change = (label: string, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } })
  change('渠道名称', 'One')
  change('服务地址', 'https://one.example.com/v1')
  change('上游密钥', 'private-key')
  change('上游模型 ID 1', 'same')
  change('输入单价 1', '0.25')
  change('输出单价 1', '1')
  expect(JSON.stringify(agent.snapshot())).not.toContain('private-key')
  expect((await agent.act({ steps: [{ ref: '保存渠道', action: 'press' }] })).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  await user.click(save)
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/admin/model-channels', expect.objectContaining({
    name: 'One', enabled: false, apiKey: 'private-key', models: [{ id: 'same', cost: { input: 0.25, output: 1 } }],
  })))
  expect(view.refresh).toHaveBeenCalledOnce()
})

test('asks for a billing decision, protects settlement and submits the exact receipt against its attempt', async () => {
  const { post, agent } = panel()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '核对费用 · request-1' }))
  expect(screen.getByText(/模型结果缺失/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '确认计费并结算' })).toBeNull()
  const step = await agent.act({ steps: [{ ref: '计费结果', action: 'setValue', args: ['已计费'] }] })
  expect(step.ok, step.error?.message).toBe(true)
  await user.type(screen.getByLabelText('上游回执或核对记录编号'), 'invoice-1')
  await user.type(screen.getByLabelText('输入 Token（不含缓存）'), '20')
  await user.type(screen.getByLabelText('输出 Token'), '10')
  await user.type(screen.getByLabelText('实际费用（美元）'), '0.01')
  expect((await agent.act({ steps: [{ ref: '确认计费并结算', action: 'press' }] })).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '确认计费并结算' }))
  expect(post).toHaveBeenCalledWith('/api/admin/model-receipts', { attemptId: 'request-1', receiptId: 'invoice-1',
    outcome: 'charged', input: 20, output: 10, cacheRead: 0, cacheWrite: 0, costMicros: 10000 })
})
