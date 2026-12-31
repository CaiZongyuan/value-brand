// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, Attachment, Conversation } from '../../packages/contracts'
import type { ServerInfo, Session } from '../../packages/client-runtime'
import { draftKey, SessionDrafts, useChatDraft } from './ChatDraft'

const session: Session = {
  server: 'https://server', serverId: 'demo', token: '',
  user: { id: 'alice', name: 'Alice', email: 'alice@example.test', role: 'user' },
}
const info: ServerInfo = {
  id: 'demo', name: 'Demo', version: 1, community: true, development: false, realtime: null, model: null,
}
const rooms: Conversation[] = (['direct', 'group'] as const).map(kind => ({
  id: kind, kind, ownerId: 'alice', title: kind, updatedAt: 1, members: [], unread: 0, preview: '',
}))
const key = (room: string) => draftKey(session.server, info.id, session.user.id, room)
const attachment = { id: 'file', name: 'a.txt', mime: 'text/plain', size: 1 }

function delayedUpload() {
  let finish!: (file: Attachment) => void
  const response = new Promise<Attachment>(resolve => { finish = resolve })
  const request = vi.fn<Api>().mockReturnValueOnce(response).mockResolvedValue(attachment)
  return { api: request as Api, request, finish }
}

function mount(api: Api, room: string) {
  return renderHook((id: string) => useChatDraft(api, key(id)), {
    initialProps: room, reactStrictMode: true,
    wrapper: ({ children }: { children: ReactNode }) => (
      <SessionDrafts api={api} session={session} info={info} rooms={rooms}>{children}</SessionDrafts>
    ),
  })
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

test.each(['direct', 'group'])('a late %s upload cannot overwrite a new login for the same user', async room => {
  const { api, request, finish } = delayedUpload()
  const first = mount(api, room)
  act(() => first.result.current.editText('旧草稿'))
  let uploading!: Promise<void>
  act(() => { uploading = first.result.current.upload([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]) })
  expect(request).toHaveBeenCalledOnce()
  first.unmount()
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)

  const next = mount(vi.fn(), room)
  act(() => next.result.current.editText('新草稿'))
  finish(attachment)
  await uploading
  expect(JSON.parse(localStorage.getItem(key(room))!)).toMatchObject({ text: '新草稿', attachments: [] })
  expect(request).toHaveBeenCalledOnce()
})

test('switching rooms keeps the upload with its original draft', async () => {
  const { api, request, finish } = delayedUpload()
  const page = mount(api, 'direct')
  let uploading!: Promise<void>
  act(() => { uploading = page.result.current.upload([new File(['a'], 'a.txt')]) })
  page.rerender('group')
  act(() => page.result.current.editText('群聊内容'))
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)
  await act(async () => {
    finish(attachment)
    await uploading
  })
  expect(page.result.current.state).toMatchObject({ text: '群聊内容', attachments: [] })
  page.rerender('direct')
  expect(page.result.current.state).toMatchObject({ text: '', attachments: [attachment], uploading: undefined })
})

test('remounting the same API reads intervening fallback edits and retires old callbacks', async () => {
  const api = vi.fn<Api>()
  const first = mount(api as Api, 'direct')
  const previous = first.result.current
  act(() => previous.editText('原入口'))
  first.unmount()
  localStorage.setItem(key('direct'), JSON.stringify({ text: '旧版回写' }))
  const next = mount(api as Api, 'direct')
  expect(next.result.current.state.text).toBe('旧版回写')
  act(() => next.result.current.editText('本次编辑'))
  previous.editText('迟到的编辑')
  await previous.send('/api/conversations/direct/messages')
  expect(api).not.toHaveBeenCalled()
  expect(JSON.parse(localStorage.getItem(key('direct'))!).text).toBe('本次编辑')
})
