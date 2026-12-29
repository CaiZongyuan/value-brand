// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Chat } from '../../../apps/web/Chat'
import { createClient, HttpError } from '../../../packages/client-runtime'
import type { Api, Conversation, Message, ViewProps } from '../../../packages/contracts/index.ts'
import type { Poll, PollDraft } from '../../../packages/contracts/polls.ts'
import { setLocale } from '../../../packages/ui/i18n'
import { EventPolls } from '../Polls'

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
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover]{display:block!important}' }))
let approve = false
const agent = createAgent({ allow: step => !step.confirm || approve })
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setLocale('zh-CN')
  approve = false
})

const group: Conversation = {
  id: 'salon', kind: 'group', title: '周末沙龙', ownerId: 'host', unread: 0, updatedAt: 1, preview: '',
  members: [{ id: 'host', name: '主持人', kind: 'human' }, { id: 'member', name: '会员', kind: 'human' }],
}
const spec = { question: '下次主题？', options: ['艺术', '摄影', '建筑'], minutes: 10 }
function poll(extra: Partial<Poll> = {}): Poll {
  return { ...spec, id: 'p1', roomId: 'salon', messageId: 'm1', creatorId: 'host', closesAt: Date.now() + 600000,
    closed: false, counts: [1, 0, 0], myChoice: null, myVersion: 0, canClose: false, eligible: true, ...extra }
}
const button = (name: string | RegExp) => screen.getByRole('button', { name })
function controls(...labels: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['closed', 'more'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(labels))
  return entries
}
function press(ref: string) {
  return agent.act({ steps: [{ ref, action: 'press' }] })
}
async function fill(ref: string, value: string | number) {
  const result = await agent.act({ steps: [{ ref, action: 'setValue', args: [value] }] })
  expect(result.ok, result.error?.message).toBe(true)
}

function workspace(admin = false) {
  const list = vi.fn(async (_path: string): Promise<Poll[]> => [])
  const post = vi.fn(async (_path: string, _body: unknown) => poll())
  const draft: PollDraft = { ...spec, id: 'draft', createdAt: 1 }
  const drafts = vi.fn(async () => [draft])
  const api: Api = async <T,>(path: string, init?: RequestInit) => {
    if (init?.method === 'POST') return await post(path, JSON.parse(String(init.body))) as T
    if (path.startsWith('/api/community/polls?')) return await list(path) as T
    if (path === '/api/community/admin/poll-drafts') return await drafts() as T
    if (path === '/api/community/admin') return { events: [{ id: 'gallery', title: '光的间隙', start: 1 }] } as T
    if (path === '/api/conversations') return [group, { ...group, id: 'gone', title: '已退出', members: [] },
      { ...group, id: 'other', title: '私聊', kind: 'direct' }] as T
    if (path.endsWith('/messages')) return ['m1', 'm2'].map((id, i): Message => ({
      id, conversationId: path.split('/')[3], createdAt: 1, sender: group.members[0], version: 1, seq: i + 1,
      text: i ? '下一条' : '投票通知', status: 'sent', mentions: [],
    })) as T
    throw new Error(path)
  }
  const view: ViewProps & { pollRevision: number } = {
    api, community: true, revision: 1, pollRevision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
    user: { id: admin ? 'host' : 'member', name: '甲', email: 'test@example.test', role: admin ? 'admin' : 'user' },
    profile: { nickname: '', assistant: 'Vivian', tone: '', instructions: '', autoMemory: false },
  }
  const client = createClient('local')
  function chat(room = group) {
    return <Chat room={room} server="local" instanceId="test" client={client} openGroup={vi.fn()} view={{ ...view }} />
  }
  return { view, list, post, drafts, chat }
}

test('管理员手填、预览两种视图，经人确认后发布，回执丢失重试复用原 ID', async () => {
  const { view, chat, post } = workspace(true)
  post.mockRejectedValueOnce(new HttpError('断网', 0))
  const { rerender } = render(chat())
  await screen.findByRole('button', { name: '发起投票' })
  expect((await press('发起投票')).ok).toBe(true)
  await screen.findByText('投票资格')
  const entries = controls('投票题目', '选项（每行一项）', '投票时长（分钟）', '投票资格', '预览投票')
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('投票题目', spec.question)
  await fill('选项（每行一项）', '艺术')
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('选项（每行一项）', Array.from({ length: 11 }, (_, index) => String(index)).join('\n'))
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('选项（每行一项）', '艺术\n' + '甲'.repeat(61))
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('选项（每行一项）', '艺术\n 艺术 ')
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('选项（每行一项）', spec.options.join('\n'))
  await fill('投票时长（分钟）', 15)
  const option = entries.find(entry => entry.label === '投票资格')?.items?.find(item => item.label.includes('光的间隙'))
  expect(option).toBeTruthy()
  await fill('投票资格', option!.label)
  view.revision++
  rerender(chat())
  expect((await press('预览投票')).ok).toBe(true)
  const preview = await screen.findByRole('dialog', { name: '预览投票' })
  expect(preview.textContent).toContain('发布后 15 分钟截止')
  expect(preview.textContent).toContain('仅限已签到的群成员 · 光的间隙')
  expect(preview.textContent).toContain(group.title)
  controls('确认发布', '返回修改', '预览大屏')
  expect((await press('预览大屏')).ok).toBe(true)
  expect(within(await screen.findByRole('dialog', { name: spec.question })).getAllByRole('meter')).toHaveLength(3)
  expect((await press('退出大屏')).ok).toBe(true)
  expect((await press('返回修改')).ok).toBe(true)
  expect(screen.getByLabelText('投票题目')).toHaveProperty('value', spec.question)
  expect((await press('预览投票')).ok).toBe(true)
  expect((await press('确认发布')).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  approve = true
  expect((await press('确认发布')).ok).toBe(true)
  await screen.findByText('断网')
  expect((await press('确认发布')).ok).toBe(true)
  await waitFor(() => expect(view.refresh).toHaveBeenCalled())
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[0]).toEqual(['/api/community/admin/polls', { ...spec, minutes: 15, eventId: 'gallery',
    roomId: group.id, clientRequestId: expect.any(String) }])
  expect(post.mock.calls[0]).toEqual(post.mock.calls[1])
})

test('运营助手草稿须先选择已加入的群，支持取消、预览、确认发布和确认丢弃', async () => {
  const { view, chat, post, drafts } = workspace(true)
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const ops: Conversation = { ...group, id: 'ops', kind: 'ops' }
  const { rerender } = render(chat(ops))
  await user.click(await screen.findByRole('button', { name: /审阅草稿/ }))
  await screen.findByText('发布到群聊')
  const choice = controls('发布到群聊').find(entry => entry.label === '发布到群聊')
  expect(choice?.items?.map(item => item.label)).toEqual([group.title])
  expect(button('预览投票')).toHaveProperty('disabled', true)
  await fill('发布到群聊', choice!.items![0].label)
  await user.click(button('取消'))
  expect(post).not.toHaveBeenCalled()
  await user.click(button(/审阅草稿/))
  await screen.findByText('发布到群聊')
  await fill('发布到群聊', group.title)
  await user.click(button('预览投票'))
  expect((await press('确认发布')).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  await user.click(button('确认发布'))
  expect(post).toHaveBeenCalledWith('/api/community/admin/polls', { ...spec, roomId: group.id,
    draftId: 'draft', clientRequestId: expect.any(String) })
  drafts.mockResolvedValue([{ ...spec, id: 'draft2', question: '春季活动', createdAt: 2 }])
  view.pollRevision++
  rerender(chat(ops))
  await user.click(await screen.findByRole('button', { name: /丢弃草稿 · 春季活动/ }))
  expect((await press('确认丢弃')).ok).toBe(false)
  await user.click(button('确认丢弃'))
  expect(post).toHaveBeenLastCalledWith('/api/community/admin/poll-drafts/draft2/discard', {})
})

test('同一群只拉一份列表，紧跟对应消息，重试与跨设备改选按版本处理', async () => {
  const { chat, post, list, view } = workspace()
  let row = poll()
  list.mockImplementation(async () => [row, poll({ id: 'hidden', question: '不可见', messageId: 'gone' })])
  post.mockRejectedValueOnce(new HttpError('断网', 0))
  const { rerender } = render(chat())
  const card = await screen.findByRole('region', { name: /投票 · 下次主题/ })
  expect(card.previousElementSibling?.id).toBe('vb-message-m1')
  expect(card.nextElementSibling?.id).toBe('vb-message-m2')
  expect(screen.queryByText('不可见')).toBeNull()
  expect(screen.queryByText('发起投票')).toBeNull()
  expect(screen.queryByText('打开大屏')).toBeNull()
  expect(list.mock.calls).toEqual([['/api/community/polls?roomId=salon']])
  controls('投给 摄影 · 下次主题？')
  expect((await press('投给 摄影')).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  approve = true
  expect((await press('投给 摄影')).ok).toBe(true)
  await screen.findByText('断网')
  row = poll({ myVersion: 1, myChoice: 1, counts: [1, 1, 0] })
  post.mockResolvedValueOnce(row)
  expect((await press('重试投票')).ok).toBe(true)
  await screen.findByText('我的选择 · 摄影')
  expect(post.mock.calls[0]).toEqual(['/api/community/polls/p1/votes', { choice: 1, version: 0, clientRequestId: expect.any(String) }])
  expect(post.mock.calls[1]).toEqual(post.mock.calls[0])
  let receipt!: (value: Poll) => void
  post.mockReturnValueOnce(new Promise(resolve => { receipt = resolve }))
  fireEvent.click(button(/改选 建筑/))
  expect(post.mock.calls[2][1]).toMatchObject({ version: 1, choice: 2 })
  row = poll({ myVersion: 3, myChoice: 0, counts: [2, 0, 0] })
  view.pollRevision++
  rerender(chat())
  await screen.findByText('我的选择 · 艺术')
  await act(async () => receipt(poll({ myVersion: 2, myChoice: 2, counts: [1, 0, 1] })))
  expect(screen.getByText('我的选择 · 艺术')).toBeTruthy()
  list.mockRejectedValueOnce(new HttpError('已退群', 403))
  view.revision++
  rerender(chat())
  await waitFor(() => expect(screen.queryByText(spec.question)).toBeNull())
})

test('大屏只有汇总，刷新票数并支持主持人提前结束', async () => {
  setLocale('en')
  const { chat, list, view, post } = workspace(true)
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  let row = poll({ canClose: true, myChoice: 0, myVersion: 1 })
  list.mockImplementation(async () => [row])
  const { rerender } = render(chat())
  const trigger = await screen.findByRole('button', { name: /Open display/ })
  await user.click(trigger)
  const display = within(await screen.findByRole('dialog', { name: spec.question }))
  expect(display.queryByText(/My vote/)).toBeNull()
  expect(display.getAllByRole('button')).toHaveLength(1)
  expect(display.getByRole('meter', { name: '艺术' }).getAttribute('aria-valuetext')).toBe('1 vote · 100%')
  row = { ...row, counts: [1, 1, 0] }
  view.pollRevision++
  rerender(chat())
  await display.findByText('2 votes')
  expect(display.getByRole('meter', { name: '艺术' }).getAttribute('aria-valuetext')).toBe('1 vote · 50%')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  await user.click(button(/End poll/))
  await user.click(button('Cancel'))
  await user.click(button(/End poll/))
  expect((await press('Confirm end')).ok).toBe(false)
  expect(post).not.toHaveBeenCalled()
  row = { ...row, canClose: false, closed: true }
  post.mockResolvedValueOnce(row)
  list.mockRejectedValueOnce(new HttpError('Offline', 0))
  await user.click(button('Confirm end'))
  expect(post).toHaveBeenCalledWith('/api/community/admin/polls/p1/close', {})
  await screen.findByText('Closed')
  expect(screen.queryByText('End poll')).toBeNull()
  await user.click(button(/Open display/))
  expect(within(screen.getByRole('dialog')).getByText('Results may be out of date')).toBeTruthy()
})

test('活动页资格刷新，服务失联时到点停投，网络恢复后更新汇总', async () => {
  vi.useFakeTimers()
  const { view, list } = workspace()
  const eventId = 'event/a'
  const row = poll({ eventId, closesAt: Date.now() + 60000 })
  list.mockResolvedValueOnce([{ ...row, eligible: false }]).mockResolvedValueOnce([row])
    .mockRejectedValueOnce(new HttpError('断网', 0)).mockResolvedValueOnce([{ ...row, closed: true, counts: [1, 0, 1] }])
  const page = () => <EventPolls view={{ ...view }} eventId={eventId} />
  const { rerender } = render(page())
  await act(async () => {})
  expect(list).toHaveBeenCalledWith('/api/community/polls?eventId=event%2Fa')
  expect(screen.getByText('请先完成活动签到。')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /投给/ })).toBeNull()
  view.revision++
  rerender(page())
  await act(async () => {})
  expect(button(/投给 摄影/)).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(60000))
  expect(screen.getByText('已结束')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /投给/ })).toBeNull()
  expect(button('重试加载投票')).toBeTruthy()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(screen.getByText('2 票')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(4)
})

test('切群后迟到列表无效，关闭社群模块后保留消息文本', async () => {
  const { view, chat, list } = workspace()
  let receipt!: (rows: Poll[]) => void
  list.mockReturnValueOnce(new Promise(resolve => { receipt = resolve }))
    .mockResolvedValueOnce([poll({ roomId: 'second', question: '周末去哪？' })])
  const { rerender } = render(chat())
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
  rerender(chat({ ...group, id: 'second' }))
  await screen.findByText('周末去哪？')
  await act(async () => receipt([poll()]))
  expect(screen.queryByText(spec.question)).toBeNull()
  view.community = false
  rerender(chat())
  await screen.findByText('投票通知')
  expect(list).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('周末去哪？')).toBeNull()
})
