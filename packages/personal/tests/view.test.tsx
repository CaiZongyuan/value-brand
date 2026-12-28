// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { jsonPost, type Api, type ViewProps } from '../../contracts/index.ts'
import type { Dashboard, Ref } from '../types.ts'
import PersonalView, { PendingCards } from '../view.tsx'
import { alice, host } from './host.ts'

vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => 'android' } }))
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
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))
let allow = false
const agent = createAgent({ allow: step => !step.confirm || allow })
let h: ReturnType<typeof host>
let view: ViewProps
const user = userEvent.setup()
const button = (name: string) => screen.getByRole('button', { name })
const dashboard = () => view.api<Dashboard>('/api/personal')

beforeEach(() => {
  h = host()
  allow = false
  const api: Api = async (path, init) => {
    const response = await h.app.request(path, init)
    const body = await response.json()
    if (!response.ok) throw new Error(body.error)
    return body
  }
  view = {
    api, user: alice, profile: h.personal.profile(alice), community: false, revision: 0,
    refresh: vi.fn(), toast: vi.fn(), writeCalendar: vi.fn(async () => '回执-1'), openRoom: vi.fn(),
  }
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  h.personal.close()
  h.db.close()
  localStorage.clear()
})

async function approvedCalendar() {
  const at = Date.now() + 3600000
  const event = { title: '展览', start: new Date(at).toISOString(), end: new Date(at + 3600000).toISOString() }
  const target = await view.api<Ref>('/api/personal', jsonPost({ requestId: 'new', action: 'calendar', event }))
  await view.api('/api/personal', jsonPost({ requestId: 'approve', action: 'approve', target }))
  return at
}

test('reconnecting after a lost receipt retries only the cached receipt, even after the server marks it unknown', async () => {
  const expires = await approvedCalendar()
  const offline: Api = (path, init) => {
    if (init?.body && JSON.parse(String(init.body)).action === 'receipt') return Promise.reject(new Error('离线'))
    return view.api(path, init)
  }
  const room = render(<PendingCards {...view} api={offline} roomId="main:alice" />)
  await user.click(await screen.findByText('写入本机日历'))
  await waitFor(() => expect(view.toast).toHaveBeenCalledWith('离线'))
  room.unmount()
  vi.spyOn(Date, 'now').mockReturnValue(expires)
  h.personal.start()
  expect((await dashboard()).cards[0].state).toBe('unknown')
  render(<PendingCards {...view} roomId="main:alice" />)
  await user.click(await screen.findByText('重新提交设备回执'))
  await waitFor(async () => expect((await dashboard()).cards[0]).toMatchObject({ state: 'done', receipt: '回执-1' }))
  expect(view.writeCalendar).toHaveBeenCalledTimes(1)
  expect(view.writeCalendar).toHaveBeenCalledWith(expect.objectContaining({ expires }))
})

test('a delayed claim response cannot start an expired native write', async () => {
  const expires = await approvedCalendar()
  const slow: Api = async <T,>(path: string, init?: RequestInit) => {
    const result = await view.api<T>(path, init)
    if (init?.body && JSON.parse(String(init.body)).action === 'claim') vi.spyOn(Date, 'now').mockReturnValue(expires)
    return result
  }
  render(<PendingCards {...view} api={slow} roomId="main:alice" />)
  await user.click(await screen.findByText('写入本机日历'))
  await screen.findByText(/等待设备回执/)
  expect(view.writeCalendar).not.toHaveBeenCalled()
})

test('agent sees settings and direct creation controls, keyboard edits, sync preserves unsaved preferences', async () => {
  const ui = render(<PersonalView {...view} section="me" />)
  await screen.findByText('助手名称')
  const components = agent.snapshot().filter(item => !item.offPage && !['closed', 'more'].includes(item.component))
  for (const item of components) expect(item.label, item.component).toBeTruthy()
  expect(components.map(c => c.label)).toEqual(expect.arrayContaining([
    '新建记忆', '新建任务', '新建技能', '新建日历', '助手名称', '怎么称呼我', '沟通风格', '给助手的叮嘱',
    '自动记住长期偏好', '主动发送任务结果', '免打扰时段', '保存偏好',
  ]))
  const result = await agent.act({ steps: [
    { ref: '助手名称', action: 'setValue', args: ['小维'] },
    { ref: '怎么称呼我', action: 'setValue', args: ['小雨姐姐'] },
    { ref: '沟通风格', action: 'setValue', args: ['简单直接'] },
    { ref: '给助手的叮嘱', action: 'setValue', args: ['先说结论'] },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  ui.rerender(<PersonalView {...view} revision={1} section="me" />)
  for (const name of ['自动记住长期偏好', '主动发送任务结果', '免打扰时段']) {
    const toggle = screen.getByRole('switch', { name })
    toggle.focus()
    const checked = toggle.getAttribute('aria-checked')
    await user.keyboard(' ')
    expect(toggle.getAttribute('aria-checked')).not.toBe(checked)
  }
  expect(screen.getByLabelText<HTMLInputElement>('助手名称').value).toBe('小维')
  await user.click(button('保存偏好'))
  await waitFor(() => expect(view.toast).toHaveBeenCalledWith('偏好已保存'))
  expect((await dashboard()).profile).toMatchObject({ assistant: '小维', nickname: '小雨姐姐', autoMemory: false })
})

test('agent can fill a direct memory and requires human confirmation to submit', async () => {
  render(<PersonalView {...view} section="me" />)
  await screen.findByText('新建记忆')
  const result = await agent.act({ steps: [
    { ref: '新建记忆', action: 'press' },
    { ref: '想让助手记住什么', action: 'setValue', args: ['喜欢人少的展览'] },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  const confirm = () => agent.act({ steps: [{ ref: '保存记忆', action: 'press' }] })
  expect((await confirm()).ok).toBe(false)
  allow = true
  expect((await confirm()).ok).toBe(true)
  await screen.findByText('喜欢人少的展览')
  expect((await dashboard()).memories).toHaveLength(1)
  await user.click(button('忘记「喜欢人少的展览」'))
  await user.click(button('返回'))
  expect((await dashboard()).memories).toHaveLength(1)
  await user.click(button('忘记「喜欢人少的展览」'))
  await user.click(button('确认忘记'))
  await waitFor(async () => expect((await dashboard()).memories).toHaveLength(0))
})

test('manual skill and scheduled task work without model tools', async () => {
  render(<PersonalView {...view} section="tasks" />)
  await user.click(await screen.findByText('新建技能'))
  await user.type(screen.getByLabelText('技能名称'), '选展')
  await user.type(screen.getByLabelText('做法与要求'), '列出交通方式')
  await user.click(button('保存技能'))
  await screen.findByText('选展')
  await user.click(button('新建任务'))
  await user.type(screen.getByLabelText('提醒内容'), '明天带门票')
  await user.click(button('保存任务'))
  await screen.findByText('明天带门票')
  await user.click(button('暂停'))
  await screen.findByText('恢复')
  expect((await dashboard()).plans[0].status).toBe('paused')
})

test('calendar card uses room filter, approved event and expiry, native receipt and a single write', async () => {
  const page = render(<PersonalView {...view} section="me" />)
  await user.click(await screen.findByText('新建日历'))
  await user.type(screen.getByLabelText('日程标题'), '周末展览')
  await user.click(button('生成日历确认卡'))
  await screen.findByText('确认日程')
  expect(view.writeCalendar).not.toHaveBeenCalled()
  const card = (await dashboard()).cards[0]
  page.unmount()
  const room = render(<PendingCards {...view} roomId="main:alice" />)
  await screen.findByText(/Vivian 本机日历/)
  await user.click(button('确认日程'))
  const write = await screen.findByText('写入本机日历')
  expect(view.writeCalendar).not.toHaveBeenCalled()
  await user.click(write)
  await waitFor(async () => expect((await dashboard()).cards[0].state).toBe('done'))
  expect(view.writeCalendar).toHaveBeenCalledTimes(1)
  expect(view.writeCalendar).toHaveBeenCalledWith(expect.objectContaining({ title: '周末展览', expires: card.expires }))
  await act(async () => room.rerender(<PendingCards {...view} roomId="other" />))
  expect(screen.queryByText('写入本机日历')).toBeNull()
})

test('watch form exposes condition, deadline and timezone and keeps the draft across revision changes', async () => {
  const page = render(<PersonalView {...view} section="me" />)
  await user.click(await screen.findByText('新建任务'))
  const choose = await agent.act({ steps: [
    { ref: '任务类型', action: 'setValue', args: ['条件巡检'] },
    { ref: '执行频率', action: 'setValue', args: ['每小时'] },
  ] })
  expect(choose.ok, choose.error?.message).toBe(true)
  await user.type(screen.getByLabelText('要助手做什么'), '检查余票')
  await user.type(screen.getByLabelText('首次满足时通知我'), '三张票')
  await user.click(button('保存任务'))
  expect((await dashboard()).plans).toHaveLength(0)
  const field = screen.getByLabelText<HTMLInputElement>('截止时间')
  expect(field.required).toBe(true)
  await act(async () => page.rerender(<PersonalView {...view} revision={2} section="me" />))
  expect(screen.getByLabelText<HTMLInputElement>('要助手做什么').value).toBe('检查余票')
  expect(screen.getByLabelText<HTMLInputElement>('执行时区').value).toBeTruthy()
  await user.type(field, '2099-01-01T18:00')
  await user.click(button('保存任务'))
  await waitFor(async () => expect((await dashboard()).plans[0]).toMatchObject({ mode: 'watch', repeat: 'hourly', condition: '三张票' }))
})
