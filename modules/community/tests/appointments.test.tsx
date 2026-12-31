// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { appointmentToolName, prepareAppointment } from '../../../packages/contracts/appointment.ts'
import type { Api, ViewProps } from '../../../packages/contracts/index.ts'
import { setLocale } from '../../../packages/ui/i18n.ts'
import AppointmentApproval from '../AppointmentApproval.tsx'
import CommunityView from '../view.tsx'
import { appointmentFixture } from './appointment-fixture.ts'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = function () {}
HTMLElement.prototype.hidePopover = function () {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = function () {}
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
let consent = false
const agent = createAgent({ allow: step => !step.confirm || consent })
let env: ReturnType<typeof appointmentFixture>
beforeEach(() => { env = appointmentFixture() })
afterEach(() => {
  cleanup()
  env.db.close()
  setLocale('zh-CN')
  consent = false
})

function props(id: string): ViewProps {
  return { api: env.api(id), user: env.getUser(id), community: true, revision: 0,
    refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false } }
}

async function step(ref: string, action = 'press', ...args: string[]) {
  const entries = agent.snapshot().filter(item => !item.offPage && !['closed', 'more'].includes(item.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(item => item.label)).toContain(ref)
  const result = await agent.act({ steps: [{ ref, action, args }] })
  expect(result.ok, result.error?.message).toBe(true)
}

async function confirm(label: string) {
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: label })
  await waitFor(() => expect(button.disabled).toBe(false))
  expect(button.hasAttribute('aria-disabled')).toBe(false)
  consent = false
  expect((await agent.act({ steps: [{ ref: label, action: 'press', args: [] }] })).ok).toBe(false)
  consent = true
  await step(label)
}

test('services opens the published slot, review can be cancelled and both roles must confirm', async () => {
  await env.open()
  const user = userEvent.setup()
  const member = props('an')
  const { unmount } = render(<CommunityView {...member} section="services" />)
  await screen.findByRole('tab', { name: '教练预约' })
  await step('社群服务', 'setValue', '教练预约')
  const trigger = await screen.findByRole('button', { name: '申请预约' })
  await user.click(trigger)
  await user.click(await screen.findByRole('button', { name: '取消' }))
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect((await env.page('xia')).records).toEqual([])
  await step('申请预约')
  await confirm('确认申请')
  await waitFor(() => expect(member.refresh).toHaveBeenCalledOnce())
  expect((await env.page('an')).records[0].status).toBe('pending')
  unmount()
  setLocale('en')
  const coach = props('xia')
  render(<CommunityView {...coach} section="services" />)
  await screen.findByRole('tab', { name: 'Coaching' })
  await step('Community services', 'setValue', 'Coaching')
  const approve = await screen.findByRole('button', { name: /Review appointment · 安然/ })
  await step(approve.getAttribute('aria-label')!)
  await confirm('Confirm approval')
  await waitFor(() => expect(coach.refresh).toHaveBeenCalledOnce())
  expect((await env.page('an')).records[0].status).toBe('approved')
})

test('the administrator can assign an ordinary coach, publish and disable with the UI SDK', async () => {
  const admin = props('lin')
  const { rerender } = render(<CommunityView {...admin} section="services" />)
  await screen.findByRole('tab', { name: '教练预约' })
  await step('社群服务', 'setValue', '教练预约')
  await screen.findByRole('button', { name: '分配教练' })
  await step('分配教练')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认分配' }).disabled).toBe(true)
  await step('会员', 'setValue', '安然')
  await step('教练', 'setValue', '小夏')
  await confirm('确认分配')
  await waitFor(() => expect(admin.refresh).toHaveBeenCalledTimes(1))
  await step('发布时段')
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '确认发布' }))
  expect(admin.refresh).toHaveBeenCalledTimes(1)
  const start = new Date(env.start + 8 * 3_600_000).toISOString().slice(0, 16)
  await step('开始时间（北京时间）', 'setValue', start)
  await confirm('确认发布')
  await waitFor(() => expect(admin.refresh).toHaveBeenCalledTimes(2))
  expect(await env.page('an')).toMatchObject({ coach: '小夏', start: env.start, enabled: true })
  rerender(<CommunityView {...admin} revision={1} section="services" />)
  await screen.findByRole('button', { name: '停用插件' })
  await step('停用插件')
  await confirm('确认停用')
  await waitFor(() => expect(admin.refresh).toHaveBeenCalledTimes(3))
  expect((await env.page('an')).enabled).toBe(false)
})

test('device assistant rechecks its lease, returns only the status and time and never shares the member name', async () => {
  await env.open()
  const command = (await env.page('an')).actions[0]
  const submit = await prepareAppointment(env.api('an'), { kind: 'button' }, command, new AbortController().signal)
  await submit()
  const coach = props('xia')
  const ping = vi.fn()
  const api: Api = async (path, init) => {
    if (path === '/api/device-runs/run/ping') return ping(JSON.parse(String(init?.body)))
    return coach.api(path, init)
  }
  const job = { runId: 'run', roomId: 'private', lease: 'lease', deviceId: 'phone', prompt: '请帮我批准预约', tools: [], allowHandoff: false }
  const call = { name: appointmentToolName, id: 'approve', args: { action: 'approve' } }
  const resolve = vi.fn()
  render(<AppointmentApproval view={{ ...coach, api }} job={job} call={call} resolve={resolve} />)
  const review = await screen.findByRole('button', { name: /审批 · 安然/ })
  await userEvent.setup().click(review)
  await confirm('确认批准')
  await waitFor(() => expect(resolve).toHaveBeenCalledWith({ text: JSON.stringify({ status: 'approved', start: env.start }) }))
  expect(ping).toHaveBeenCalledWith({ lease: 'lease', deviceId: 'phone' })
  expect((await env.page('an')).records[0].status).toBe('approved')
})
