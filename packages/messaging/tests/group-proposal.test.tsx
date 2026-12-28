// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ViewProps } from '../../contracts/index.ts'
import { GroupProposal } from '../../directory/GroupProposal.tsx'
import { fixture } from './fixture.ts'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
let allow = false
const agent = createAgent({ allow: step => !step.confirm || allow })
let f: ReturnType<typeof fixture>
let view: ViewProps & { roomId: string }

beforeEach(async () => {
  allow = false
  f = fixture()
  f.hold()
  const roomId = f.chat.main(f.alice)
  view = {
    roomId, user: f.alice, profile: f.services.personal.profile(f.alice), community: true, revision: 0,
    refresh: vi.fn(), toast: vi.fn(), writeCalendar: vi.fn(), openRoom: vi.fn(),
    api: async (path, init) => {
      const response = await f.app.request(path, init)
      const body = await response.json()
      if (!response.ok) throw new Error(body.error)
      return body
    },
  }
  f.chat.send(f.alice, roomId, { clientMessageId: 'one', text: '帮我建群' })
  await Promise.resolve()
  const tool = f.chat.context!(f.calls[0]).tools.find(tool => tool.name === 'propose_group')!
  await tool.execute({ title: '一起看展', memberIds: ['bob', 'agent:events'], firstMessage: '三点见。' }, f.controls[0].signal)
  f.controls[0].finish('请核对')
})
afterEach(() => {
  cleanup()
  f.chat.close()
  f.db.close()
})

test('核对委托身份、名单和首条消息，ui-sdk 操作须由本人确认', async () => {
  render(<GroupProposal {...view} />)
  await screen.findByRole('heading', { name: '一起看展' })
  expect(screen.getByText(/Vivian.*你是群主/)).toBeTruthy()
  expect(screen.getByText('bob')).toBeTruthy()
  expect(screen.getByText('活动助手')).toBeTruthy()
  expect(screen.getByText('三点见。')).toBeTruthy()
  const controls = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'closed' && entry.component !== 'more')
  expect(controls.map(entry => entry.label)).toEqual(['取消建群', '确认建群'])
  expect(controls[1].confirm).toContain('邀请bob、活动助手并发送「三点见。」')
  const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
  expect((await press('取消建群')).ok).toBe(false)
  expect((await press('确认建群')).ok).toBe(false)
  expect(await f.invites(f.bob)).toEqual([])
  allow = true
  expect((await press('确认建群')).ok).toBe(true)
  await screen.findByText('已建群 · 一起看展')
  const group = (await f.rooms()).find(room => room.kind === 'group')!
  expect(view.openRoom).toHaveBeenCalledExactlyOnceWith(group.id)
  expect(view.refresh).toHaveBeenCalledOnce()
})

test('切换私人话题时立即清除旧卡，支持键盘取消和多端刷新', async () => {
  const user = userEvent.setup()
  const page = render(<GroupProposal {...view} />)
  await screen.findByRole('button', { name: '确认建群' })
  const other = await f.create({ kind: 'topic' })
  page.rerender(<GroupProposal {...view} roomId={other.id} />)
  expect(screen.queryByText('三点见。')).toBeNull()
  page.rerender(<GroupProposal {...view} />)
  const cancel = await screen.findByRole('button', { name: '取消建群' })
  await user.tab()
  expect(document.activeElement).toBe(cancel)
  await user.keyboard('{Enter}')
  await screen.findByText('已取消建群 · 一起看展')
  expect(view.openRoom).not.toHaveBeenCalled()
  expect(await f.invites(f.bob)).toEqual([])
  page.rerender(<GroupProposal {...view} revision={1} />)
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull())
})

test('卡片已过期时给出结果并移除确认操作', async () => {
  f.db.prepare('UPDATE chat_group_proposals SET expiresAt=0').run()
  render(<GroupProposal {...view} />)
  await screen.findByText('建群卡片已过期 · 一起看展')
  expect(screen.queryByRole('button')).toBeNull()
})
