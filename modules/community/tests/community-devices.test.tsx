// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { ticketScope, type CommunityDevicesPage } from '../../../packages/contracts/community-device.ts'
import type { ViewProps } from '../../../packages/contracts/index.ts'
import { CommunityDevices } from '../CommunityDevices.tsx'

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
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
afterEach(() => {
  cleanup()
  approved = false
})

function setup() {
  const start = Date.now() + 3600_000
  const page: CommunityDevicesPage = {
    devices: [{ ...ticketScope, name: '画廊电脑', eventId: 'gallery', account: 'desk', deviceId: 'computer',
      communityId: 'community', lastSeen: Date.now(), state: 'active', online: true, expiresAt: start, version: 2 }],
    events: [{ id: 'gallery', title: '导览', start }],
    pending: [{ runId: 'run', eventId: 'gallery', deviceId: null, deadline: start }],
    receipts: [{ runId: 'old', attempt: 1, receivedAt: Date.now(), late: true, deviceId: 'computer', result: { remaining: 5 } }],
  }
  const post = vi.fn(async (_path: string, _input: unknown) => ({ code: 'one-time-secret', pairUntil: start, deviceId: 'desk' }))
  const view: ViewProps = {
    user: { id: 'admin', role: 'admin', name: 'Lin', email: 'lin@example.test' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    community: true, revision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
    api: async <T,>(path: string, init?: RequestInit) => init?.method === 'POST'
      ? await post(path, JSON.parse(String(init.body))) as T : structuredClone(page) as T,
  }
  render(<CommunityDevices view={view} />)
  return post
}

function controls(...labels: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['closed', 'more'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(labels))
  return entries
}

async function step(ref: string, value?: string) {
  const result = await agent.act({ steps: [{ ref, action: value ? 'setValue' : 'press', args: value ? [value] : [] }] })
  expect(result.ok, result.error?.message).toBe(true)
}

test('授权前核对活动与账号，配对码仅向人显示，键盘可取消', async () => {
  const user = userEvent.setup()
  const post = setup()
  const button = await screen.findByRole('button', { name: '登记电脑' })
  controls('刷新设备状态', '登记电脑', '暂停 · 画廊电脑', '撤销授权 · 画廊电脑')
  expect(screen.getByText('在线')).toBeTruthy()
  expect(screen.getByText(/等待设备/)).toBeTruthy()
  expect(screen.getByText(/余票 5 · 迟到/)).toBeTruthy()
  button.focus()
  await user.keyboard('{Enter}')
  await user.click(screen.getByRole('button', { name: '授权并生成配对码' }))
  expect(post).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '取消' }))
  await waitFor(() => expect(document.activeElement).toBe(button))
  await step('登记电脑')
  const entries = controls('电脑名称', '授权活动', '票务账号别名', '授权并生成配对码')
  await step('电脑名称', '常开电脑')
  await step('授权活动', entries.find(item => item.label === '授权活动')!.items![0].label)
  await step('票务账号别名', 'desk')
  expect((await agent.act({ steps: [{ ref: '授权并生成配对码', action: 'press' }] })).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  approved = true
  await step('授权并生成配对码')
  const code = await screen.findByText('one-time-secret')
  expect(code.closest('[data-agent-hidden]')).toBeTruthy()
  expect(JSON.stringify(agent.snapshot())).not.toContain('one-time-secret')
  expect(post).toHaveBeenCalledExactlyOnceWith('/api/community/admin/devices', { ...ticketScope,
    name: '常开电脑', account: 'desk', eventId: 'gallery' })
  await step('完成')
  expect(code.isConnected).toBe(false)
})

test('暂停与撤权要求人工确认，并按登记版本提交', async () => {
  const post = setup()
  await screen.findByText('在线')
  for (const [action, label] of [['pause', '暂停'], ['revoke', '撤销授权']]) {
    approved = false
    await step(label + ' · 画廊电脑')
    expect((await agent.act({ steps: [{ ref: '确认' + label, action: 'press' }] })).ok).toBe(false)
    approved = true
    await step('确认' + label)
    expect(post).toHaveBeenLastCalledWith('/api/community/admin/devices/computer', { action, version: 2 })
  }
  expect(post).toHaveBeenCalledTimes(2)
})
