// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import { setLocale } from '../ui/i18n.ts'
import { GroupProposal } from './GroupProposal.tsx'
import Directory from './view.tsx'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => undefined
HTMLElement.prototype.hidePopover = () => undefined
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => undefined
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
const agent = createAgent({ allow: step => !step.confirm || approved })
afterEach(() => {
  approved = false
  cleanup()
  setLocale('zh-CN')
})

const me: Participant = { id: 'alice', kind: 'human', name: '小林' }
const friend: Participant = { id: 'summer', kind: 'human', name: '小夏' }
const advisor: Participant = { id: 'advisor', kind: 'human', name: '顾问' }
const mine: Participant = { id: 'agent:alice', kind: 'agent', ownerId: me.id, name: 'Vivian' }
const other: Participant = { id: 'agent:summer', kind: 'agent', ownerId: friend.id, name: 'Vivian' }
const events: Participant = { id: 'agent:events', kind: 'agent', name: '活动助手' }
const room: Conversation = {
  id: 'exhibit', title: '周末看展', kind: 'group', members: [me, friend, mine],
  updatedAt: 12345, unread: 2, preview: '三点以后可以', ownerId: me.id,
}
const invite = {
  id: 'first', conversationId: 'new', title: '周六茶会', inviterId: other.id,
  inviter: other.name, onBehalfOf: friend.id, status: 'pending', participantId: me.id,
}

function setup() {
  const posts = vi.fn(async (path: string, body: unknown): Promise<unknown> => {
    if (path.endsWith('/cancel')) return { status: 'cancelled' }
    if (path.startsWith('/api/invitations/')) return { status: (body as { accept: boolean }).accept ? 'accepted' : 'declined' }
    return room
  })
  const data: Record<string, unknown> = {
    '/api/participants': [me, friend, advisor, mine, other, events, { kind: 'agent', name: '运营助手', id: 'agent:ops' }],
    '/api/conversations': [
      { ...room, id: 'main', kind: 'main', title: '主对话' },
      { ...room, id: 'direct', members: [me, friend], title: friend.name, kind: 'direct', unread: 0, preview: '你好' },
      room,
    ],
    '/api/invitations?all=1': [
      invite,
      { ...invite, id: 'assistant', participantId: mine.id },
      { ...invite, id: 'sent', participantId: other.id },
      { ...invite, id: 'old', status: 'expired' },
    ],
  }
  const props = {
    user: { id: me.id, name: me.name, email: 'a@example.test', role: 'user' },
    profile: { assistant: mine.name, nickname: '', tone: '', instructions: '', autoMemory: false },
    api: async <T,>(path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return await posts(path, JSON.parse(String(init.body))) as T
      if (!(path in data)) throw new Error('未知接口 ' + path)
      return data[path] as T
    },
    revision: 0, community: true, refresh: vi.fn(), toast: vi.fn(),
    openRoom: vi.fn(), onClose: vi.fn(), writeCalendar: vi.fn(),
  } satisfies ViewProps & { onClose: () => void }
  return { props, posts, data, user: userEvent.setup() }
}

function button(name: string | RegExp) {
  return screen.getByRole('button', { name })
}

function pendingResponse<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

function checkNames(...expected: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'closed' && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(expected))
}

test('会话只列出私聊和群聊，联系人复用已有会话或发起真人私聊', async () => {
  const { props, posts, user } = setup()
  render(<Directory {...props} mode="messages" />)
  await screen.findByText(room.preview)
  checkNames('消息分类', '创建群聊')
  expect(screen.queryByText('主对话')).toBeNull()
  expect(screen.getByLabelText('2 条未读')).toBeTruthy()
  await user.click(button(/周末看展/))
  expect(props.openRoom).toHaveBeenCalledWith(room.id)
  await user.click(screen.getByRole('tab', { name: '联系人' }))
  expect(screen.queryByText('运营助手')).toBeNull()
  expect(screen.queryByRole('button', { name: /Vivian/ })).toBeNull()
  await user.click(button(/小夏.*发起私聊/))
  expect(props.openRoom).toHaveBeenCalledWith('direct')
  expect(posts).not.toHaveBeenCalled()
  posts.mockResolvedValueOnce({ ...room, id: 'new-direct' })
  await user.click(button(/顾问.*发起私聊/))
  expect(posts).toHaveBeenCalledWith('/api/conversations', { kind: 'direct', peerId: advisor.id })
  expect(props.openRoom).toHaveBeenCalledWith('new-direct')
  await user.click(button('创建群聊'))
  await user.click(button('取消'))
  expect(screen.getByRole('tab', { name: '联系人' }).getAttribute('aria-selected')).toBe('true')
  expect(props.onClose).not.toHaveBeenCalled()
})

test('邀请只允许本人和自己的助手响应，区分代邀、等待、过期与回复后的可见范围', async () => {
  const { props, user, posts } = setup()
  render(<Directory {...props} mode="messages" />)
  const tab = await screen.findByRole('tab', { name: /群邀请.*2/ })
  await user.click(tab)
  expect(screen.getByText('已过期')).toBeTruthy()
  expect(screen.getByText('等待接受')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: /^接受/ })).toHaveLength(2)
  expect(screen.getAllByText(/Vivian（AI） 代表小夏/).length).toBeGreaterThan(0)
  await confirmAction(user, /拒绝Vivian/, '取消')
  expect(posts).not.toHaveBeenCalled()
  await confirmAction(user, /拒绝Vivian/, '确认拒绝')
  expect(posts).toHaveBeenCalledWith('/api/invitations/assistant', { accept: false })
  expect(props.toast).toHaveBeenCalledWith('已拒绝邀请')
  expect(screen.queryByRole('button', { name: /接受Vivian/ })).toBeNull()
  expect(screen.getByText('已拒绝')).toBeTruthy()
  await confirmAction(user, /接受你/, '确认接受')
  expect(posts).toHaveBeenCalledWith('/api/invitations/first', { accept: true })
  expect(props.openRoom).toHaveBeenCalledWith(invite.conversationId)
})

test('不在群内的主人可在邀请记录确认撤回自己的助手', async () => {
  const { props, user, posts, data } = setup()
  data['/api/invitations?all=1'] = [
    { ...invite, status: 'accepted', participantId: mine.id, assistantActive: true },
    { ...invite, id: 'old', status: 'accepted', participantId: mine.id, assistantActive: false },
  ]
  render(<Directory {...props} mode="messages" />)
  await user.click(await screen.findByRole('tab', { name: /群邀请/ }))
  const title = '从「周六茶会」撤回我的助手'
  checkNames(title)
  await confirmAction(user, title, '取消')
  expect(posts).not.toHaveBeenCalled()
  await confirmAction(user, title, '确认撤回助手')
  expect(posts).toHaveBeenCalledExactlyOnceWith('/api/invitations/first/withdraw', {})
  expect(props.openRoom).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: title })).toBeNull()
})

test('代助手接受邀请不会把主人带入群聊', async () => {
  const { props, user, posts } = setup()
  render(<Directory {...props} mode="messages" />)
  await user.click(await screen.findByRole('tab', { name: /群邀请/ }))
  await confirmAction(user, /接受Vivian/, '确认接受')
  expect(posts).toHaveBeenCalledWith('/api/invitations/assistant', { accept: true })
  expect(props.openRoom).not.toHaveBeenCalled()
})

test('同名助手按身份选择，代建支持预览、修改、保留草稿与原请求重试', async () => {
  const { props, posts, user } = setup()
  const view = render(<Directory {...props} mode="create" />)
  const title = await screen.findByRole('textbox', { name: '群名' })
  expect(button('预览建群').hasAttribute('disabled')).toBe(true)
  await user.type(title, ' 周末看展 ')
  await user.click(screen.getByRole('radio', { name: '请 Vivian 代建' }))
  for (const name of ['邀请小夏', '邀请Vivian · 小夏的助手', '邀请活动助手']) {
    const checkbox = screen.getByRole('checkbox', { name })
    checkbox.focus()
    await user.keyboard(' ')
    expect(checkbox.getAttribute('aria-checked')).toBe('true')
  }
  await user.type(screen.getByLabelText('首条消息'), '三点见')
  view.rerender(<Directory {...props} revision={2} mode="create" />)
  await user.click(button('预览建群'))
  expect(screen.getByText('Vivian（AI）代你建群，你是群主')).toBeTruthy()
  expect(screen.getByText('三点见')).toBeTruthy()
  expect(screen.getByText('直接加入')).toBeTruthy()
  await user.click(button('返回修改'))
  expect(screen.getByDisplayValue('三点见')).toBeTruthy()
  await user.click(button('预览建群'))
  expect(posts).not.toHaveBeenCalled()
  posts.mockRejectedValueOnce(new Error('连接中断'))
  await user.click(button('确认建群'))
  expect((await screen.findByRole('alert')).textContent).toContain('连接中断')
  expect(document.activeElement).toBe(screen.getByRole('alert'))
  await user.click(button('重试'))
  expect(posts).toHaveBeenCalledTimes(2)
  expect(posts.mock.calls[0]).toEqual(posts.mock.calls[1])
  expect(posts).toHaveBeenCalledWith('/api/conversations', {
    kind: 'group', title: room.title, memberIds: [friend.id, other.id, events.id],
    delegateId: mine.id, firstMessage: '三点见', clientRequestId: expect.any(String),
  })
  expect(props.openRoom).toHaveBeenCalledWith(room.id)
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('ui-sdk 可以编辑群聊，发送邀请前需本人批准', async () => {
  const { props, posts } = setup()
  render(<Directory {...props} mode="create" />)
  await screen.findByRole('textbox', { name: '群名' })
  checkNames('群名', '首条消息', '发起人', '邀请成员', '预览建群', '取消')
  const result = await agent.act({ steps: [
    { ref: '群名', action: 'setValue', args: ['新群'] },
    { ref: '首条消息', action: 'setValue', args: ['你好'] },
    { ref: '邀请活动助手', action: 'setChecked', args: [true] },
    { ref: '预览建群', action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByText('新群')).toBeTruthy()
  const confirm = { steps: [{ ref: '确认建群', action: 'press' }] }
  expect((await agent.act(confirm)).ok).toBe(false)
  expect(posts).not.toHaveBeenCalled()
  approved = true
  expect((await agent.act(confirm)).ok).toBe(true)
  expect(posts).toHaveBeenCalledWith('/api/conversations', {
    kind: 'group', title: '新群', memberIds: [events.id], firstMessage: '你好', clientRequestId: expect.any(String),
  })
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('已有群由群内个人助手代邀其他人，已加入者不能再选', async () => {
  const { props, user, posts } = setup()
  render(<Directory {...props} mode="members" room={room} />)
  await user.click(await screen.findByRole('button', { name: '邀请成员' }))
  expect(screen.queryByRole('checkbox', { name: '邀请小夏' })).toBeNull()
  await user.click(screen.getByRole('radio', { name: '请 Vivian 代邀' }))
  await user.click(screen.getByRole('checkbox', { name: '邀请顾问' }))
  await user.click(button('预览邀请'))
  await user.click(button('确认邀请'))
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/invite', {
    memberIds: [advisor.id], delegateId: mine.id, clientRequestId: expect.any(String),
  })
  expect(props.refresh).toHaveBeenCalledOnce()
  expect(props.onClose).not.toHaveBeenCalled()
})

test('邀请预览期间入群或撤回的成员需要重新核对，取消后回到成员列表', async () => {
  const { props, user, posts } = setup()
  const view = render(<Directory {...props} mode="members" room={room} />)
  await user.click(await screen.findByRole('button', { name: '邀请成员' }))
  await user.click(screen.getByRole('radio', { name: '请 Vivian 代邀' }))
  await user.click(screen.getByRole('checkbox', { name: '邀请顾问' }))
  await user.click(button('预览邀请'))
  const changed = { ...room, members: [me, friend, advisor] }
  view.rerender(<Directory {...props} mode="members" room={changed} revision={1} />)
  expect((await screen.findByRole('alert')).textContent).toContain('成员已变化')
  expect(button('确认邀请').getAttribute('aria-disabled')).toBe('true')
  await user.click(button('确认邀请'))
  await user.click(button('返回修改'))
  expect(screen.queryByRole('checkbox', { name: '邀请顾问' })).toBeNull()
  expect(screen.queryByRole('radio')).toBeNull()
  await user.click(button('取消'))
  expect(button('邀请成员')).toBeTruthy()
  expect(posts).not.toHaveBeenCalled()
})

test('重新加载后能取消建群，较旧的联系人请求不会覆盖新身份或清空草稿', async () => {
  const { props, data, user, posts } = setup()
  delete data['/api/participants']
  const view = render(<Directory {...props} mode="create" />)
  await screen.findByRole('alert')
  data['/api/participants'] = [me, friend]
  await user.click(button('重新加载'))
  await user.type(await screen.findByRole('textbox', { name: '群名' }), '小聚')
  const old = pendingResponse<Participant[]>()
  data['/api/participants'] = old.promise
  view.rerender(<Directory {...props} mode="create" revision={1} />)
  data['/api/participants'] = [me, advisor]
  view.rerender(<Directory {...props} mode="create" revision={2} />)
  const checkbox = await screen.findByRole('checkbox', { name: '邀请顾问' })
  old.resolve([me, friend])
  await user.click(checkbox)
  expect(screen.queryByRole('checkbox', { name: '邀请小夏' })).toBeNull()
  await user.click(button('预览建群'))
  expect(screen.getByText('小聚')).toBeTruthy()
  await user.click(button('取消'))
  expect(props.onClose).toHaveBeenCalledOnce()
  expect(posts).not.toHaveBeenCalled()
})

test('建群提交中防止重复点击，关闭后才到达的响应不会抢走当前对话', async () => {
  const { props, user, posts } = setup()
  const pending = pendingResponse<Conversation>()
  posts.mockReturnValueOnce(pending.promise)
  const view = render(<Directory {...props} mode="create" />)
  await user.type(await screen.findByRole('textbox', { name: '群名' }), '小聚')
  await user.click(screen.getByText('小夏'))
  await user.click(button('预览建群'))
  await user.dblClick(button('确认建群'))
  expect(posts).toHaveBeenCalledOnce()
  view.unmount()
  pending.resolve(room)
  await waitFor(() => expect(props.refresh).toHaveBeenCalledOnce())
  expect(props.openRoom).not.toHaveBeenCalled()
  expect(props.onClose).not.toHaveBeenCalled()
})

async function confirmAction(user: ReturnType<typeof userEvent.setup>, trigger: string | RegExp, confirm: string) {
  await user.click(button(trigger))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: confirm }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
}

test('群主可以取消移除、确认移除或关闭群聊', async () => {
  const { props, posts, user } = setup()
  render(<Directory {...props} mode="members" room={room} />)
  await screen.findByRole('button', { name: '移除小夏' })
  checkNames('邀请成员', '移除小夏', '关闭群聊')
  await confirmAction(user, '移除小夏', '取消')
  expect(posts).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(button('移除小夏'))
  await confirmAction(user, '移除小夏', '确认移除')
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/remove', { participantId: friend.id })
  await confirmAction(user, '关闭群聊', '确认关闭群聊')
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/close', {})
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('普通成员只能撤回自己的助手或退出群聊，私聊仅查看成员', async () => {
  const { props, posts, user } = setup()
  const view = render(<Directory {...props} mode="members" room={{ ...room, ownerId: friend.id }} />)
  await screen.findByRole('button', { name: '退出群聊' })
  expect(screen.queryByRole('button', { name: /移除|关闭群聊/ })).toBeNull()
  await confirmAction(user, '撤回Vivian · 我的助手', '确认撤回')
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/remove', { participantId: mine.id })
  await confirmAction(user, '退出群聊', '确认退出群聊')
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/leave', {})
  view.rerender(<Directory {...props} mode="members" room={{ ...room, kind: 'direct' }} />)
  expect(screen.queryByRole('button')).toBeNull()
})

test('助手重新加入后撤回确认失效，重新确认只提交最新成员版本', async () => {
  const { props, posts, user } = setup()
  const first = { ...room, ownerId: friend.id, audienceVersion: 3 }
  const title = '撤回Vivian · 我的助手'
  const view = render(<Directory {...props} mode="members" room={first} />)
  await user.click(await screen.findByRole('button', { name: title }))
  const dialog = await screen.findByRole('alertdialog')
  const confirm = within(dialog).getByRole('button', { name: '确认撤回' })
  expect((await agent.act({ steps: [{ ref: '确认撤回', action: 'press' }] })).ok).toBe(false)
  view.rerender(<Directory {...props} mode="members" room={{ ...first, unread: 0 }} />)
  expect(screen.getByRole('alertdialog')).toBe(dialog)
  const rejoined = { ...first, audienceVersion: 5 }
  view.rerender(<Directory {...props} mode="members" room={rejoined} />)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  fireEvent.click(confirm)
  expect(posts).not.toHaveBeenCalled()
  checkNames(title, '退出群聊')
  await confirmAction(user, title, '确认撤回')
  expect(posts).toHaveBeenCalledExactlyOnceWith('/api/conversations/exhibit/remove', {
    participantId: mine.id, audienceVersion: 5,
  })
  await confirmAction(user, '退出群聊', '确认退出群聊')
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/leave', { audienceVersion: 5 })
})

test('旧版群列表成员变化时也关闭移除确认', async () => {
  const { props, posts, user } = setup()
  const view = render(<Directory {...props} mode="members" room={room} />)
  await user.click(await screen.findByRole('button', { name: '移除小夏' }))
  await screen.findByRole('alertdialog')
  view.rerender(<Directory {...props} mode="members" room={{ ...room, members: [me, friend] }} />)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(posts).not.toHaveBeenCalled()
})

test('未读筛选与近期内容搜索可以叠加，刷新清空未读后可回到全部会话', async () => {
  const { props, data, user } = setup()
  const page = render(<Directory {...props} mode="messages" />)
  await screen.findByText(room.preview)
  checkNames('搜索会话或近期消息', '仅未读')
  await user.click(button('仅未读'))
  expect(screen.queryByText('你好')).toBeNull()
  const search = screen.getByRole('searchbox')
  await user.type(search, '三点')
  expect(screen.getByText(room.title)).toBeTruthy()
  await user.type(search, '前')
  expect(screen.getByText('没有匹配的会话')).toBeTruthy()
  await user.click(button('清空搜索'))
  expect(document.activeElement).toBe(search)
  data['/api/conversations'] = [{ ...room, unread: 0 }]
  page.rerender(<Directory {...props} mode="messages" revision={1} />)
  await user.click(await screen.findByRole('button', { name: '查看全部会话' }))
  expect(screen.getByText(room.title)).toBeTruthy()
  expect(button('仅未读').getAttribute('aria-pressed')).toBe('false')
})

test('从空会话进入联系人，按类型及助手主人筛选，建群返回时保留筛选及焦点', async () => {
  const { props, data, user } = setup()
  data['/api/conversations'] = []
  setLocale('en')
  const page = render(<Directory {...props} mode="messages" />)
  await user.click(await screen.findByRole('button', { name: 'View contacts' }))
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Contacts' }))
  checkNames('Search contacts', 'Contact type')
  await user.click(button('Assistants'))
  expect(screen.queryByRole('button', { name: /Chat/ })).toBeNull()
  const result = await agent.act({ steps: [{ ref: 'Search contacts', action: 'setValue', args: ['小夏'] }] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByText('Vivian · 小夏’s assistant')).toBeTruthy()
  expect(screen.queryByText(/My assistant/)).toBeNull()
  await user.click(button('New group'))
  expect(document.activeElement).toBe(screen.getByLabelText('Group name'))
  await user.click(button('Back'))
  expect(document.activeElement).toBe(button('New group'))
  setLocale('zh-CN')
  page.rerender(<Directory {...props} mode="messages" />)
  expect(screen.getByDisplayValue('小夏')).toBeTruthy()
  expect(screen.getByText('Vivian · 小夏的助手')).toBeTruthy()
})

test('邀请加载失败不会阻断会话，接受时以服务器过期结果为准', async () => {
  const { props, data, user, posts } = setup()
  delete data['/api/invitations?all=1']
  render(<Directory {...props} mode="messages" />)
  await screen.findByText(room.preview)
  await user.click(screen.getByRole('tab', { name: '群邀请' }))
  await screen.findByRole('alert')
  data['/api/invitations?all=1'] = [invite]
  await user.click(button('重新加载'))
  await screen.findByRole('button', { name: /接受你/ })
  posts.mockResolvedValueOnce({ status: 'expired' })
  await confirmAction(user, /接受你/, '确认接受')
  expect(screen.getByText('已过期')).toBeTruthy()
  expect(props.toast).toHaveBeenCalledWith('已过期')
  expect(props.openRoom).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: /接受你/ })).toBeNull()
})

test('仅可撤销本人或助手代本人发出的待处理邀请', async () => {
  const { props, data, user, posts } = setup()
  data['/api/invitations?all=1'] = [
    { ...invite, id: 'sent', participantId: advisor.id, onBehalfOf: me.id, inviterId: mine.id },
    { ...invite, id: 'other', participantId: advisor.id },
    { ...invite, id: 'expired', participantId: advisor.id, inviterId: me.id, onBehalfOf: null, expiresAt: 1 },
  ]
  render(<Directory {...props} mode="messages" />)
  await user.click(await screen.findByRole('tab', { name: '群邀请' }))
  await screen.findByText('已过期')
  expect(screen.getAllByRole('button', { name: /撤销/ })).toHaveLength(1)
  await confirmAction(user, /撤销顾问/, '确认撤销邀请')
  expect(posts).toHaveBeenCalledExactlyOnceWith('/api/invitations/sent/cancel', {})
  expect(screen.getByText('已取消')).toBeTruthy()
})

test('筛选邀请名单保留隐藏选择，委托人自动加入，预览返回后原载荷重试复用请求 ID', async () => {
  const { props, posts, user } = setup()
  const page = render(<Directory {...props} mode="create" />)
  const title = await screen.findByLabelText('群名')
  await user.type(title, '看展')
  await user.click(screen.getByRole('checkbox', { name: '邀请Vivian · 我的助手' }))
  await user.click(screen.getByRole('radio', { name: '请 Vivian 代建' }))
  expect(screen.queryByRole('checkbox', { name: '邀请Vivian · 我的助手' })).toBeNull()
  const search = screen.getByRole('searchbox')
  await user.type(search, '小夏')
  await user.click(screen.getByRole('checkbox', { name: '邀请小夏' }))
  await user.clear(search)
  await user.type(search, '顾问{Enter}')
  await user.click(screen.getByRole('checkbox', { name: '邀请顾问' }))
  expect(button('取消选择小夏')).toBeTruthy()
  setLocale('en')
  page.rerender(<Directory {...props} mode="create" />)
  expect(screen.getByDisplayValue('看展')).toBeTruthy()
  await user.click(button('Review group'))
  expect(screen.getByText('Vivian will join automatically.')).toBeTruthy()
  posts.mockRejectedValueOnce(new Error('连接中断'))
  await user.click(button('Create'))
  expect((await screen.findByRole('alert')).textContent).toContain('Try again')
  act(() => { window.dispatchEvent(new Event('value-brand-back', { cancelable: true })) })
  expect(document.activeElement).toBe(screen.getByLabelText('Group name'))
  await user.click(button('Review group'))
  await user.click(button('Create'))
  expect(posts.mock.calls[0]).toEqual(posts.mock.calls[1])
  expect(posts.mock.calls[1][1]).toMatchObject({ memberIds: [friend.id, advisor.id], delegateId: mine.id })
})

test('已提交且待接受的成员不可重复选择，返回时聚焦邀请入口', async () => {
  const { props, data, user, posts } = setup()
  data['/api/invitations?all=1'] = [{ ...invite, conversationId: room.id, participantId: advisor.id, inviterId: me.id }]
  render(<Directory {...props} mode="members" room={room} />)
  await user.click(await screen.findByRole('button', { name: '邀请成员' }))
  await screen.findByText('已邀请')
  await user.click(screen.getByRole('checkbox', { name: '邀请顾问' }))
  expect(button('预览邀请').hasAttribute('disabled')).toBe(true)
  await user.click(button('返回'))
  expect(document.activeElement).toBe(button('邀请成员'))
  expect(posts).not.toHaveBeenCalled()
})

test('中文选词期间不会误提交，提交失败后修改首条消息会分配新请求 ID', async () => {
  const { props, user, posts } = setup()
  render(<Directory {...props} mode="create" />)
  const title = await screen.findByLabelText('群名')
  await user.type(title, '看展')
  await user.click(screen.getByRole('checkbox', { name: '邀请小夏' }))
  fireEvent.compositionStart(title)
  fireEvent.submit(title.closest('form')!)
  expect(button('预览建群')).toBeTruthy()
  fireEvent.compositionEnd(title)
  await user.click(button('预览建群'))
  posts.mockRejectedValueOnce(new Error('连接中断'))
  await user.click(button('确认建群'))
  await user.click(button('返回修改'))
  await user.type(screen.getByLabelText('首条消息'), '请带伞')
  await user.click(button('预览建群'))
  await user.click(button('确认建群'))
  const requests = posts.mock.calls.map(([, body]) => (body as { clientRequestId: string }).clientRequestId)
  expect(new Set(requests).size).toBe(2)
})

test('ui-sdk 接受助手邀请时须批准具体群聊与助手，拒绝授权不写入', async () => {
  const { props, posts, user } = setup()
  render(<Directory {...props} mode="messages" />)
  await user.click(await screen.findByRole('tab', { name: /群邀请/ }))
  const trigger = await screen.findByRole('button', { name: /接受Vivian/ })
  await user.click(trigger)
  const confirm = button('确认接受').getAttribute('data-agent-confirm')
  expect(confirm).toContain('Vivian · 我的助手')
  expect(confirm).toContain(invite.title)
  expect((await agent.act({ steps: [{ ref: '确认接受', action: 'press' }] })).ok).toBe(false)
  expect(posts).not.toHaveBeenCalled()
})

test('英文建群提案保留原始内容、同名身份和确认权限', async () => {
  const { props, data, posts } = setup()
  setLocale('en')
  data['/api/conversations/main/group-proposal'] = {
    id: 'proposal', status: 'pending', title: room.title, firstMessage: room.preview,
    members: [{ ...friend, sameName: true }, events], expiresAt: Date.now() + 60000,
  }
  render(<GroupProposal {...props} roomId="main" />)
  await screen.findByText(room.preview)
  checkNames('Cancel', 'Create group')
  expect(button('Create group').getAttribute('data-agent-confirm')).toContain('小夏 (summer)')
  expect((await agent.act({ steps: [{ ref: 'Create group', action: 'press' }] })).ok).toBe(false)
  expect(posts).not.toHaveBeenCalled()
})
