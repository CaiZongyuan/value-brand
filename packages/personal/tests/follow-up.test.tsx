// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { jsonPost, type Api, type ViewProps } from '../../contracts/index.ts'
import { setLocale } from '../../ui/i18n'
import { followUps } from '../follow-up/items.ts'
import { stamp } from '../labels.tsx'
import { Store } from '../store.ts'
import type { Attention, Dashboard, Execution, PendingCard, Plan, Ref, Source } from '../types.ts'
import PersonalView from '../view.tsx'
import { admin, alice, host } from './host.ts'

vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => 'android' } }))
Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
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
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

let allow = false
const agent = createAgent({ allow: step => !step.confirm || allow })
const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
const user = userEvent.setup()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const now = Date.parse('2026-11-01T05:30:00Z')
const hour = 3_600_000
const source: Source = { via: 'chat', roomId: 'topic:kyoto', messageId: 'message', at: now - hour }
const task = {
  id: 'task', version: 3, inputVersion: 1, updated: now, text: '联系顾问', source, mode: 'reminder',
  start: '2026-11-01T06:30', repeat: 'daily', zone: 'UTC', status: 'active', next: now + hour,
} satisfies Plan
const card: PendingCard = {
  id: 'event', version: 1, updated: now, source, kind: 'calendar', state: 'pending', expires: now + hour,
  event: { id: 'expo', title: '艺术展', start: new Date(now + hour).toISOString(), end: new Date(now + 2 * hour).toISOString() },
}
const run: Execution = {
  id: 'first', planId: task.id, planVersion: 1, manual: false, status: 'succeeded', scheduled: now - hour,
  attempts: 1, sends: 4, retryAt: now, finished: now, result: '已保存的结果', delivery: 'failed',
}
let h: ReturnType<typeof host>
let store: Store
let view: ViewProps
let writes: unknown[]
const dashboard = () => view.api<Dashboard>('/api/personal')

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  h = host()
  store = new Store(h.services)
  allow = false
  writes = []
  const api: Api = async (path, init) => {
    if (init?.body) writes.push(JSON.parse(String(init.body)))
    const response = await h.app.request(path, init)
    const body = await response.json()
    if (!response.ok) throw new Error(body.error)
    return body
  }
  view = {
    api, user: alice, profile: h.personal.profile(alice), community: false, revision: 0,
    refresh: vi.fn(), toast: vi.fn(), writeCalendar: vi.fn(async () => 'receipt'), openRoom: vi.fn(),
  }
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setLocale('zh-CN')
  h.personal.close()
  h.services.chat.close()
  h.db.close()
  localStorage.clear()
})

test('uses notification calendar days across the DST fold and gives each actionable plan one place', async () => {
  const data = await dashboard()
  data.notifications.zone = 'America/New_York'
  const midnight = Date.parse('2026-11-02T05:00Z')
  const goal: Plan = { ...task, id: 'goal', mode: 'goal', repeat: 'daily', deadline: midnight + 23 * hour,
    steps: [{ text: '订房', blocker: '等待回复' }, { text: '订车' }] }
  data.plans = [
    { ...task, id: 'later', next: midnight - 1 }, { ...task, id: 'tomorrow', next: midnight }, task, goal,
    { ...goal, id: 'distant', next: midnight, deadline: midnight + 24 * hour },
    { ...goal, id: 'past', deadline: now }, { ...goal, id: 'finished', status: 'completed' },
    { ...task, id: 'paused', status: 'paused' }, { ...task, id: 'cancelled', status: 'cancelled' },
    { ...task, id: 'blocked', status: 'paused', reason: '请启用技能或更换关联技能' },
    { ...task, id: 'failed', status: 'failed' }, { ...task, id: 'done', status: 'completed' },
    { ...task, id: 'obsolete', status: 'completed', inputVersion: 2 },
    { ...task, id: 'running', next: null, status: 'paused' },
  ]
  data.runs = [
    { ...run, id: 'newer', delivery: 'delivered' }, { ...run, id: 'older', status: 'failed', delivery: undefined },
    { ...run, planId: 'done' }, { ...run, planId: 'obsolete' }, { ...run, planId: 'cancelled' },
    { ...run, planId: 'running', status: 'queued', delivery: undefined },
  ]
  data.cards = [card, { ...card, id: 'expired', expires: now }, { ...card, id: 'waiting', state: 'waiting', expires: now },
    { ...card, id: 'unknown', state: 'unknown', expires: now }, { ...card, id: 'done', state: 'done' }]
  const groups = followUps(data, now)
  expect(groups.decisions.map(row => row.item.id)).toEqual(['unknown', 'event'])
  expect(groups.issues.map(row => row.item.id).sort()).toEqual(['blocked', 'done', 'failed'])
  expect(groups.deadlines.map(row => row.item.id)).toEqual(['goal'])
  expect(groups.agenda.map(row => row.item.id)).toEqual(['running', 'task', 'later'])
  expect(groups.nextChange).toBe(card.expires)
  expect(followUps({ ...data, cards: [] }, now).nextChange).toBe(midnight)
})

test('keyboard and agent review a topic request from Tasks without a write, then approve and wait for the device', async () => {
  store.put(alice.id, 'card', card)
  store.put(alice.id, 'plan', task)
  store.put(admin.id, 'plan', { ...task, text: '其他账号' })
  const respond = vi.spyOn(h.services, 'respond')
  const changes = h.events.length
  render(<PersonalView {...view} section="tasks" />)
  await screen.findByText('联系顾问')
  button('待跟进').focus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('heading', { name: '待跟进' })).toBeTruthy()
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByText('其他账号')).toBeNull()
  expect(screen.getByText('有效至 ' + stamp(card.expires, 'Asia/Shanghai'))).toBeTruthy()
  await user.click(button('查看「艺术展」的原对话'))
  expect(view.openRoom).toHaveBeenCalledWith(source.roomId, source.messageId)
  const trigger = button(/^查看「艺术展」 · 待确认/)
  trigger.focus()
  await user.keyboard(' ')
  expect(await screen.findByRole('dialog', { name: '操作详情' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  const components = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component))
  for (const entry of components) expect(entry.label, entry.component).toBeTruthy()
  expect(components.map(entry => entry.label)).toEqual(expect.arrayContaining(['全部任务', '查看「艺术展」的原对话', trigger.getAttribute('aria-label')]))
  const review = await press(trigger.getAttribute('aria-label')!)
  expect(review.ok, review.error?.message).toBe(true)
  await screen.findByText('确认日程')
  expect((await press('确认日程')).ok).toBe(false)
  expect(writes).toEqual([])
  expect(h.events).toHaveLength(changes)
  expect(respond).not.toHaveBeenCalled()
  allow = true
  expect((await press('确认日程')).ok).toBe(true)
  await screen.findByText('写入本机日历')
  expect(view.writeCalendar).not.toHaveBeenCalled()
  expect(writes).toMatchObject([{ action: 'approve', target: { id: card.id, version: 1 } }])
  await user.click(button('关闭'))
  await user.click(button(/^查看「艺术展」 · 等待设备/))
  await user.click(await screen.findByText('写入本机日历'))
  await waitFor(async () => expect((await dashboard()).cards[0].state).toBe('done'))
  await screen.findByText('日历 · 已完成')
  expect(view.writeCalendar).toHaveBeenCalledTimes(1)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText('艺术展')).toBeNull()
})

test('the private header counts only actionable items and schedules a missing receipt check', async () => {
  store.put(alice.id, 'card', card)
  store.put(alice.id, 'card', { ...card, id: 'sending', state: 'writing', updated: now - 30_000 })
  store.put(alice.id, 'card', { ...card, id: 'old', expires: now })
  store.put(admin.id, 'card', { ...card, id: 'other' })
  store.put(alice.id, 'plan', task)
  store.put(alice.id, 'run', run)
  const before = h.events.length
  const read = () => view.api<Attention>('/api/personal/attention')
  expect(await read()).toEqual({ decisions: 1, issues: 1, running: 0, deadlines: 0, nextChange: now + 30_000 })
  vi.mocked(Date.now).mockReturnValue(now + 30_000)
  expect(await read()).toMatchObject({ decisions: 2, device: 'unknown' })
  expect(h.events).toHaveLength(before)
  expect(writes).toEqual([])
})

test('one task surfaces an earlier failed delivery and retries that exact result without rerunning', async () => {
  setLocale('en')
  store.put(alice.id, 'plan', task)
  store.put(alice.id, 'run', run)
  store.put(alice.id, 'run', { ...run, id: 'second', scheduled: now, delivery: 'delivered', result: '更新的结果' })
  render(<PersonalView {...view} section="followups" />)
  await screen.findByText('Delivery failed · Reminder')
  expect(screen.getAllByText(task.text)).toHaveLength(1)
  expect(screen.queryByText('Today’s tasks')).toBeNull()
  await user.click(button(/^Review “联系顾问” · Delivery failed/))
  const dialog = await screen.findByRole('dialog', { name: 'Task details' })
  expect(within(dialog).getByText(run.result!)).toBeTruthy()
  await user.click(button('Retry delivery'))
  await waitFor(async () => expect((await dashboard()).runs[1].delivery).toBe('pending'))
  expect(writes).toMatchObject([{ action: 'retryDelivery', id: run.id }])
  await user.keyboard('{Escape}')
  await screen.findByText('Today’s tasks')
  expect(screen.queryByText('Needs attention')).toBeNull()
  await user.click(button('All tasks'))
  expect(screen.getByRole('tab', { name: 'Tasks' }).getAttribute('aria-selected')).toBe('true')
})

test('goal review follows the selected id through a revision and supports running and stopping from the plan', async () => {
  const goal = { text: '安排京都旅行', steps: ['确认预算', '选酒店'], start: '2026-11-01T06:00', end: '2026-11-02T06:00', zone: 'UTC', repeat: 'daily' }
  const target = await view.api<Ref>('/api/personal', jsonPost({ requestId: 'new', action: 'goal', goal }))
  const page = render(<PersonalView {...view} section="followups" />)
  await screen.findByText('下一步 · 确认预算')
  expect(screen.getAllByText(goal.text)).toHaveLength(1)
  await user.click(button(/^查看「安排京都旅行」/))
  await screen.findByText('已完成 0 / 2 步')
  await view.api('/api/personal', jsonPost({ requestId: 'step', action: 'goalStep', target, op: 'complete' }))
  store.put(alice.id, 'plan', task)
  page.rerender(<PersonalView {...view} revision={1} section="followups" />)
  await screen.findByText('已完成 1 / 2 步')
  await user.click(button('立即执行'))
  const stop = await screen.findByRole('button', { name: '停止本次执行「安排京都旅行」' })
  await user.click(stop)
  await user.click(button('返回'))
  expect((await dashboard()).runs[0].status).toBe('queued')
  await user.click(stop)
  await user.click(button('确认停止本次'))
  await waitFor(async () => expect((await dashboard()).runs[0]).toMatchObject({ status: 'cancelled', planId: target.id }))
  await user.click(button('修改剩余计划'))
  const remaining = await screen.findByLabelText('剩余步骤（每行一步）')
  await user.clear(remaining)
  await user.type(remaining, '比较民宿')
  await user.click(button('预览修改'))
  await screen.findByRole('button', { name: '确认修改' })
  expect((await dashboard()).plans.find(plan => plan.id === target.id)).toMatchObject({ steps: [{ text: '确认预算' }, { text: '选酒店' }] })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getAllByText(goal.text)).toHaveLength(1)
  expect(screen.queryByText('临近截止')).toBeNull()
})

test('returning to the foreground reloads the dashboard and changing clients drops the old view and late responses', async () => {
  store.put(alice.id, 'plan', task)
  const page = render(<PersonalView {...view} section="followups" />)
  await screen.findByText(task.text)
  store.put(alice.id, 'card', card)
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await screen.findByText('艺术展')
  await user.click(button(/^查看「艺术展」 · 待确认/))
  await screen.findByText('确认日程')
  let finish!: () => void
  const late = new Promise<void>(resolve => { finish = resolve })
  const reconnect: Api = async path => {
    await late
    return view.api(path)
  }
  page.rerender(<PersonalView {...view} api={reconnect} section="followups" />)
  expect(screen.queryByText('确认日程')).toBeNull()
  expect(screen.queryByText(task.text)).toBeNull()
  const other: Api = async path => (await h.app.request(path, { headers: { 'x-user': admin.id } })).json()
  page.rerender(<PersonalView {...view} user={admin} api={other} section="followups" />)
  await screen.findByText('暂时没有待跟进的事项')
  await act(async () => finish())
  expect(screen.queryByText('艺术展')).toBeNull()
  expect(writes).toEqual([])
})

test('keyboard moves between events and the notification day rolls over without a revision or a write', async () => {
  const midnight = Date.parse('2026-11-01T16:00Z')
  store.put(alice.id, 'plan', task)
  store.put(alice.id, 'plan', { ...task, id: 'another', text: '带上门票', next: now + 2 * hour })
  store.put(alice.id, 'plan', { ...task, id: 'next', text: '出发', next: midnight })
  vi.useFakeTimers()
  vi.setSystemTime(now)
  await act(async () => { render(<PersonalView {...view} section="followups" />) })
  const items = screen.getAllByRole('listitem')
  expect(items).toHaveLength(2)
  items[0].focus()
  fireEvent.keyDown(items[0], { key: 'ArrowDown' })
  expect(document.activeElement).toBe(items[1])
  fireEvent.keyDown(items[1], { key: 'ArrowUp' })
  expect(document.activeElement).toBe(items[0])
  await act(async () => vi.advanceTimersByTimeAsync(midnight - now))
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByText('出发')).toBeTruthy()
  expect(writes).toEqual([])
})
