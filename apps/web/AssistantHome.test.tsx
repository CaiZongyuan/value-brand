// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient } from '../../packages/client-runtime'
import { CompanionProvider } from '../../packages/companion'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import { Store } from '../../packages/personal/store'
import { host, alice } from '../../packages/personal/tests/host'
import { setLocale } from '../../packages/ui/i18n'
import { Chat } from './Chat'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.checkVisibility = () => true
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover]{display:block!important}' }))

const now = Date.now()
const main: Conversation = {
  id: 'main:alice', ownerId: alice.id, kind: 'main', members: [], title: '', preview: '请帮我查余票', updatedAt: now, unread: 0,
}
const direct: Conversation = { ...main, id: 'direct', kind: 'direct', preview: '好友的私人留言' }
const source = { roomId: main.id, via: 'chat', messageId: 'original', at: now } as const
const message: Message = {
  id: source.messageId, seq: 1, version: 1, text: main.preview, status: 'sent', createdAt: now, conversationId: main.id,
  sender: { id: alice.id, name: alice.name, kind: 'human' }, mentions: [],
}
const agent = createAgent()
const header = document.createElement('div')
let h: ReturnType<typeof host>

beforeEach(() => {
  h = host()
  document.body.append(header)
  vi.stubGlobal('matchMedia', (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  header.remove()
  h.personal.close()
  h.db.close()
  localStorage.clear()
  setLocale('zh-CN')
  vi.unstubAllGlobals()
})

function setup() {
  const requests: string[] = []
  const view: ViewProps = {
    user: alice, profile: h.personal.profile(alice), revision: 0, community: false,
    toast: vi.fn(), openRoom: vi.fn(), refresh: vi.fn(), writeCalendar: vi.fn(),
    api: async <T,>(path: string, init?: RequestInit) => {
      requests.push(path)
      if (path.endsWith('/messages')) return [message] as T
      if (path.endsWith('/group-proposal')) return null as T
      const response = await h.app.request(path, init)
      if (!response.ok) throw new Error(response.statusText)
      return response.json()
    },
  }
  const client = createClient('local')
  const opened = vi.fn()
  function chat(room: Conversation, jump = false) {
    return <CompanionProvider storageKey="profile-pet">
      <Chat view={view} server="local" instanceId="one" room={room} client={client} openGroup={vi.fn()}
        assistant={{ header, rooms: [main, direct], revision: view.revision, connection: 'online', connectionLabel: '已连接' }}
        source={jump ? source : undefined} onLocated={opened} />
    </CompanionProvider>
  }
  const result = render(chat(main))
  return { user: userEvent.setup(), requests, view, opened, show: (room: Conversation, jump = false) => result.rerender(chat(room, jump)) }
}

test('the assistant profile loads private sections on demand and follows an approval back to its message', async () => {
  const store = new Store(h.services)
  store.put(alice.id, 'card', { kind: 'memory', id: 'm1', source, state: 'pending', text: '偏好人少的展览',
    version: 1, updated: now, expires: now + 3600000 })
  store.put(alice.id, 'memory', { source, text: '喜欢下午场', topic: '看展', updated: now, version: 1, id: 'm2' })
  const { user, requests, view, show, opened } = setup()
  await screen.findByText('1 项等你确认')
  expect(requests).not.toContain('/api/personal')
  const input = screen.getByRole('textbox', { name: '输入消息' })
  await user.type(input, '保留草稿')
  const home = await agent.act({ steps: [{ ref: '打开Vivian的助手主页', action: 'press' }] })
  expect(home.ok, home.error?.message).toBe(true)
  const panel = within(await screen.findByRole('dialog', { name: 'Vivian' }))
  await panel.findByText('偏好人少的展览')
  expect(panel.getByRole('tab', { name: '待跟进' }).getAttribute('aria-selected')).toBe('true')
  await user.click(panel.getByRole('tab', { name: '动态' }))
  expect(panel.getByText(main.preview)).toBeTruthy()
  expect(panel.queryByText(direct.preview)).toBeNull()
  await user.click(panel.getByRole('tab', { name: '记忆' }))
  expect(panel.getByText('喜欢下午场')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '待跟进' }))
  await user.click(panel.getByRole('button', { name: '查看「偏好人少的展览」的原对话' }))
  expect(view.openRoom).toHaveBeenCalledWith(main.id, source.messageId)
  show(main, true)
  await waitFor(() => expect(document.activeElement?.id).toBe('vb-message-original'))
  expect(opened).toHaveBeenCalledTimes(1)
  expect(input).toHaveProperty('value', '保留草稿')
  const count = requests.length
  show(direct)
  await screen.findByRole('textbox')
  expect(header.textContent).toBe('')
  expect(requests.slice(count).some(path => path.startsWith('/api/personal'))).toBe(false)
})

test('without decisions the profile opens activity and Escape returns to the title', async () => {
  setLocale('en')
  const { user } = setup()
  const title = screen.getByRole('button', { name: /Open Vivian/ })
  await user.click(title)
  const active = await screen.findByRole('tab', { name: 'Activity' })
  expect(active.getAttribute('aria-selected')).toBe('true')
  await user.click(screen.getByRole('button', { name: 'Change assistant appearance' }))
  await user.click(screen.getByRole('radio', { name: 'Cloud' }))
  expect(header.querySelector('.assistant-portrait [data-shape="cloud"]')).toBeTruthy()
  await user.click(screen.getByRole('tab', { name: 'Tasks' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(title))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(header.querySelector('.assistant-avatar [data-shape="cloud"]')).toBeTruthy()
})

test('after calendar approval, the header distinguishes waiting for the phone, writing and a lost receipt', async () => {
  const store = new Store(h.services)
  const card = { kind: 'calendar', id: 'visit', source, version: 1, updated: Date.now(), expires: now + 3600000,
    event: { id: 'event', title: '看展', start: new Date(now).toISOString(), end: new Date(now + 7200000).toISOString() } } as const
  store.put(alice.id, 'card', { ...card, state: 'waiting' })
  const { view, show } = setup()
  await within(header).findByText('等待手机写入日历')
  store.put(alice.id, 'card', { ...card, state: 'writing' })
  view.revision++
  show(main)
  await within(header).findByText('等待手机回执')
  expect(header.querySelector('.assistant-bell b')).toBeNull()
  store.put(alice.id, 'card', { ...card, state: 'unknown' })
  view.revision++
  show(main)
  await within(header).findByText('需要核对手机日历')
  expect(header.querySelector('.assistant-bell b')?.textContent).toBe('1')
  expect(view.writeCalendar).not.toHaveBeenCalled()
})
