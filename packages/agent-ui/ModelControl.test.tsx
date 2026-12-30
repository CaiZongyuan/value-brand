// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { ViewProps } from '../contracts'
import type { AgentSettings } from '../contracts/agent'
import { ModelControl } from './ModelControl'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))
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
  vi.unstubAllGlobals()
})

const usage = { usedTokens: 35, reservedTokens: 6, usedMicros: 240, reservedMicros: 20, resetsAt: 0 }
async function open(daily: AgentSettings['daily']) {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const settings: AgentSettings = {
    model: 'chat', reasoning: 'off', enabled: true, mode: 'new-api', period: '2026-12', remainingQuota: null,
    models: [{ id: 'chat', label: 'Chat', levels: ['off'], contextWindow: 10000 }],
    usedTokens: 1000, monthlyTokens: 1000, daily,
  }
  const view: ViewProps = {
    api: vi.fn().mockResolvedValue(settings), user: { id: 'me', role: 'user', name: 'A', email: '' }, revision: 0,
    community: false, profile: { assistant: '', nickname: '', instructions: '', tone: '', autoMemory: true },
    refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  render(<ModelControl view={view} />)
  await screen.findByText('Chat · 不思考')
  const result = await agent.act({ steps: [{ ref: '模型与用量', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  return screen.findByRole('meter')
}

test.each([
  { dailyTokens: 100, dailyBudgetMicros: null, reading: '35%' },
  { dailyTokens: null, dailyBudgetMicros: 1000, reading: '24%' },
])('shows settled daily usage of $reading and the independent monthly warning', async ({ reading, ...limits }) => {
  const meter = await open({ ...usage, ...limits })
  expect(meter.getAttribute('aria-label')).toBe('今日已用')
  expect(meter.getAttribute('aria-valuetext')).toBe(reading)
  expect(meter.textContent).toBe(reading)
  expect(screen.getByText(/北京时间 00:00/)).toBeTruthy()
  expect(screen.getByText('另有用量待结算')).toBeTruthy()
  expect(screen.getByText('本月额度已用尽')).toBeTruthy()
  expect(screen.queryByText('网关余额暂不可用')).toBeNull()
})

test('distinguishes a zero daily grant from the monthly fallback', async () => {
  const meter = await open({ ...usage, dailyTokens: 0, dailyBudgetMicros: null })
  expect(meter.getAttribute('aria-label')).toBe('今日可用')
  expect(meter.textContent).toBe('0%')
  expect(screen.getByText('今日额度已用尽')).toBeTruthy()
})
