// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import { Collaborate } from './Collaborate.tsx'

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
})

const mine: Participant = { id: 'agent:alice', kind: 'agent', ownerId: 'alice', name: 'Vivian' }
const other: Participant = { id: 'agent:bob', kind: 'agent', ownerId: 'bob', name: 'Vivian' }
const events: Participant = { id: 'agent:events', kind: 'agent', name: '活动助手' }
const room: Conversation = {
  id: 'exhibit', title: '周末看展', ownerId: 'alice', kind: 'group', unread: 0, preview: '', updatedAt: 1,
  members: [{ id: 'alice', kind: 'human', name: '小林' }, { id: 'bob', kind: 'human', name: '小夏' }, mine, other],
}

function setup(tasks: { rootId: string; text: string }[] = []) {
  const posts = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({}))
  const view = {
    user: { id: 'alice', name: '小林', email: 'a@example.test', role: 'user' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    api: async <T,>(path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return await posts(path, JSON.parse(String(init.body))) as T
      expect(path).toBe('/api/conversations/exhibit/collaborations')
      return tasks as T
    },
    revision: 0, community: true, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  } satisfies ViewProps
  return { view, posts, user: userEvent.setup() }
}

function button(name: string) {
  return screen.getByRole('button', { name })
}

test('仅在有两位可用助手的群里提供协作，取消后恢复焦点', async () => {
  const { view, user, posts } = setup()
  const page = render(<Collaborate room={{ ...room, kind: 'direct' }} view={view} />)
  expect(screen.queryByRole('button')).toBeNull()
  page.rerender(<Collaborate room={{ ...room, members: [mine, events] }} view={{ ...view, community: false }} />)
  expect(screen.queryByRole('button')).toBeNull()
  page.rerender(<Collaborate room={room} view={view} />)
  await user.tab()
  expect(document.activeElement).toBe(button('协作'))
  await user.keyboard('{Enter}')
  await screen.findByRole('dialog', { name: '助手协作' })
  await user.click(button('确认协作'))
  await user.click(button('取消'))
  await waitFor(() => expect(document.activeElement).toBe(button('协作')))
  expect(posts).not.toHaveBeenCalled()
})

test('键盘选定两位不同助手，仅在任务非空时确认，连接中断后沿用请求 ID', async () => {
  const { view, user, posts } = setup()
  const page = render(<Collaborate view={view} room={room} />)
  await user.click(button('协作'))
  const first = await screen.findByRole('radiogroup', { name: '先处理' })
  const second = screen.getByRole('radiogroup', { name: '接续汇总' })
  within(first).getByRole('radio', { name: 'Vivian · 我的助手' }).focus()
  await user.keyboard('{ArrowRight}')
  expect(within(second).queryByRole('radio', { name: /小夏/ })).toBeNull()
  await user.keyboard('{Tab} ')
  expect(within(second).getByRole('radio').getAttribute('aria-checked')).toBe('true')
  expect(button('确认协作').hasAttribute('disabled')).toBe(true)
  await user.type(screen.getByRole('textbox', { name: '协作任务' }), '  安排看展 ')
  posts.mockRejectedValueOnce(new Error('连接中断'))
  await user.click(button('确认协作'))
  expect((await screen.findByRole('alert')).textContent).toContain('连接中断')
  page.rerender(<Collaborate room={room} view={{ ...view, revision: 1 }} />)
  await user.click(button('确认协作'))
  expect(posts).toHaveBeenCalledTimes(2)
  expect(posts.mock.calls[0]).toEqual(posts.mock.calls[1])
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/collaborations', {
    text: '安排看展', agentIds: [other.id, mine.id], clientRequestId: expect.any(String),
  })
  expect(view.refresh).toHaveBeenCalledOnce()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(document.activeElement).toBe(button('协作'))
})

test('助手离群后须重新选择，切换房间时关闭旧任务', async () => {
  const { view, user, posts } = setup()
  const page = render(<Collaborate view={view} room={room} />)
  await user.click(button('协作'))
  const first = await screen.findByRole('radiogroup', { name: '先处理' })
  await user.click(within(first).getByRole('radio', { name: /我的助手/ }))
  const second = screen.getByRole('radiogroup', { name: '接续汇总' })
  await user.click(within(second).getByRole('radio'))
  await user.type(screen.getByRole('textbox'), '安排看展')
  expect(button('确认协作').hasAttribute('disabled')).toBe(false)
  const updated = { ...room, members: room.members.filter(m => m.id !== other.id).concat(events) }
  page.rerender(<Collaborate view={view} room={updated} />)
  expect(button('确认协作').hasAttribute('disabled')).toBe(true)
  await user.click(within(second).getByRole('radio', { name: '活动助手' }))
  expect(button('确认协作').hasAttribute('disabled')).toBe(false)
  page.rerender(<Collaborate view={view} room={{ ...room, id: 'other' }} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(posts).not.toHaveBeenCalled()
})

test('ui-sdk 可以按身份指定步骤，提交和停止协作都要求本人确认', async () => {
  const { view, posts } = setup([{ rootId: 'first', text: '比较展览' }])
  render(<Collaborate view={view} room={room} />)
  const opened = await agent.act({ steps: [{ ref: '协作', action: 'press' }] })
  expect(opened.ok, opened.error?.message).toBe(true)
  await screen.findByText('比较展览')
  const controls = agent.snapshot().filter(item => !item.offPage && item.component !== 'closed' && item.component !== 'more')
  for (const item of controls) expect(item.label).toBeTruthy()
  expect(controls.map(item => item.label)).toEqual(expect.arrayContaining([
    '助手协作', '先处理', '接续汇总', '协作任务', '确认协作', '停止协作「比较展览」',
  ]))
  const items = controls.find(item => item.label === '先处理')?.items
  expect(items?.map(item => item.label)).toEqual(['Vivian · 我的助手', 'Vivian · 小夏的助手'])
  const filled = await agent.act({ steps: [
    { ref: '先处理', action: 'setValue', args: [items![0].value] },
    { ref: '接续汇总', action: 'setValue', args: [items![1].value] },
    { ref: '协作任务', action: 'setValue', args: ['对比路线'] },
  ] })
  expect(filled.ok, filled.error?.message).toBe(true)
  const confirm = { steps: [{ ref: '确认协作', action: 'press' }] }
  const cancel = { steps: [{ ref: '停止协作', action: 'press' }] }
  expect((await agent.act(confirm)).ok).toBe(false)
  expect((await agent.act(cancel)).ok).toBe(false)
  expect(posts).not.toHaveBeenCalled()
  approved = true
  expect((await agent.act(confirm)).ok).toBe(true)
  expect(posts).toHaveBeenCalledWith('/api/conversations/exhibit/collaborations', {
    text: '对比路线', agentIds: [mine.id, other.id], clientRequestId: expect.any(String),
  })
  await agent.act({ steps: [{ ref: '协作', action: 'press' }] })
  await screen.findByText('比较展览')
  expect((await agent.act(cancel)).ok).toBe(true)
  expect(posts).toHaveBeenCalledWith('/api/runs/first/stop', {})
})
