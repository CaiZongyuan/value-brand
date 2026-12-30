// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { ViewProps } from '../../packages/contracts'
import type { Membership } from '../../packages/contracts/membership'
import MembershipPage from './Membership'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.checkVisibility = () => true
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))
const agent = createAgent({ allow: action => !action.confirm })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function self(): Membership {
  return {
    user: { name: 'Lin', role: 'user', email: 'lin@example.test', id: 'lin' }, level: 'free', managed: true,
    version: 0, policyVersion: 2, pending: null, expiresAt: null,
    usage: { usedTokens: 300, reservedTokens: 100, usedMicros: 0, reservedMicros: 0, resetsAt: Date.now() + 100000 },
    models: [{ id: 'a', label: 'GLM Flash' }, { id: 'b', label: 'GLM Pro' }],
    plans: [
      { level: 'free', dailyTokens: 1000, dailyBudgetMicros: null, priceMicros: 0, allowedModels: ['a'] },
      { level: 'vip', dailyTokens: 30000, dailyBudgetMicros: null, priceMicros: 5000000, allowedModels: ['a', 'b'] },
      { level: 'pro', dailyTokens: null, dailyBudgetMicros: 500000, priceMicros: null, allowedModels: ['a', 'b'] },
    ],
  }
}

test('会员中心显示实际剩余与升级权益，确认申请、等待和撤回，禁止代理静默提交', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const user = userEvent.setup()
  const value = self()
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (!init?.body) return value
    const input = JSON.parse(String(init.body))
    if (path.endsWith('/request')) {
      expect(input).toMatchObject({ level: 'vip', policyVersion: 2, version: 0 })
      return { ...value, pending: { id: input.operationId, requestedAt: Date.now(), level: 'vip' }, version: 1 }
    }
    expect(input).toMatchObject({ requestId: JSON.parse(String(api.mock.calls[1][1]?.body)).operationId, version: 1 })
    return { ...value, version: 2 }
  })
  render(<MembershipPage view={{ user: value.user, api } as unknown as ViewProps} />)
  expect(await screen.findByText('60%')).toBeTruthy()
  expect(screen.getAllByText('GLM Pro').length).toBeGreaterThan(0)
  const press = (name: string) => user.click(screen.getByRole('button', { name }))
  await press('申请升级至 VIP')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText(/不会自动扣费/)).toBeTruthy()
  expect((await agent.act({ steps: [{ ref: '提交申请', action: 'press' }] })).ok).toBe(false)
  expect(api).toHaveBeenCalledOnce()
  await press('提交申请')
  await screen.findByText('等待管理员确认')
  await press('撤销申请')
  await press('确认撤销')
  await waitFor(() => expect(screen.queryByText('等待管理员确认')).toBeNull())
  expect(api.mock.calls.map(row => row[0])).toEqual(['/api/membership', '/api/membership/request', '/api/membership/cancel'])
})
