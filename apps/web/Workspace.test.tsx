// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as runtime from '../../packages/client-runtime'
import { fixture } from '../../packages/messaging/tests/fixture'
import { hasTopic, openDevelopment } from '../../packages/light-apps/widgets/topics'
import { Workspace } from './Workspace'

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

const server = 'http://localhost'
const info = { id: 'demo', name: 'Test', version: 1, community: false, development: true, realtime: null, model: null }
let f: ReturnType<typeof fixture>
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const failed = (status: number) => () => Response.json({ error: '请求失败 ' + status }, { status })

function delayedResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  f = fixture()
  localStorage.setItem('vb-preset', 'classic')
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  f.chat.close()
  f.db.close()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  approved = false
})

function mount(responses: Record<string, () => Response | Promise<Response>> = {}) {
  const follow = vi.spyOn(runtime, 'follow').mockReturnValue(() => {})
  const signOut = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url)
    if (responses[pathname]) return responses[pathname]()
    if (pathname === '/api/me') return Response.json(f.alice)
    if (pathname === '/api/profile') return Response.json(f.services.personal.profile(f.alice))
    if (pathname.startsWith('/api/personal/')) return Response.json([])
    return f.app.request(pathname + search, init)
  })
  render(<Workspace session={{ server, serverId: info.id, user: f.alice, token: 'test' }}
    info={info} signOut={signOut} onPersonal={vi.fn()} />)
  const change = follow.mock.calls[0][3]
  const refresh = () => act(async () => change(new Set()))
  const remove = (id: string) => act(async () => change(new Set(['removed']), new Map([['removed', new Set([id])]])))
  return { responses, refresh, remove, signOut }
}

async function direct() {
  const room = await f.create({ kind: 'direct', peerId: f.bob.id })
  f.chat.send(f.bob, room.id, { text: '周末去看展', clientMessageId: 'invite' })
  return room
}

async function press(label: string | RegExp) {
  const button = agent.snapshot().find(item => !item.offPage && item.actions.includes('press') &&
    (typeof label === 'string' ? item.label === label : label.test(item.label ?? '')))
  expect.assert(button, String(label))
  const result = await agent.act({ steps: [{ ref: button.ref, action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
}

test('资料和邀请停机时可确认发送真人私聊，服务恢复后补齐资料、邀请且保留草稿', async () => {
  const room = await direct()
  const { responses } = mount({ '/api/profile': failed(503), '/api/invitations': failed(503) })
  await press('消息')
  await screen.findByText('周末去看展', {}, { timeout: 3000 })
  const controls = agent.snapshot().filter(item => !item.offPage && !['closed', 'more'].includes(item.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining(['消息分类', '搜索会话或近期消息']))
  await press(/bob.*周末去看展/)
  await screen.findByLabelText('输入消息', { selector: 'textarea' })
  const write = await agent.act({ steps: [{ ref: '输入消息', action: 'setValue', args: ['下午三点'] }] })
  expect(write.ok, write.error?.message).toBe(true)
  expect((await agent.act({ steps: [{ ref: '发送', action: 'press' }] })).ok).toBe(false)
  expect(await f.messages(room.id, f.bob)).toHaveLength(1)
  approved = true
  await press('发送')
  await screen.findByText('已送达')
  expect((await f.messages(room.id, f.bob)).map(row => row.text)).toEqual(['周末去看展', '下午三点'])
  expect(f.calls).toHaveLength(0)
  const input = screen.getByLabelText('输入消息', { selector: 'textarea' })
  fireEvent.input(input, { target: { value: '未提交' } })
  responses['/api/profile'] = () => Response.json({ ...f.services.personal.profile(f.alice), assistant: '小云' })
  await f.create({ kind: 'group', title: '周末看展群', memberIds: [f.alice.id] }, f.bob)
  delete responses['/api/invitations']
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(screen.getAllByRole('button', { name: '消息' })[0].textContent).toBe('消息1'))
  expect(input.isConnected).toBe(true)
  expect(input).toHaveProperty('value', '未提交')
  await press('助手')
  await screen.findByRole('button', { name: '打开小云的助手主页' })
})

test('前台恢复时独立补拉邀请，资料仍在等待也能看到新邀请', async () => {
  await f.create({ kind: 'group', title: '周末看展群', memberIds: [f.alice.id] }, f.bob)
  const pending = delayedResponse()
  const { responses, refresh } = mount({ '/api/profile': () => pending.promise, '/api/invitations': failed(503) })
  await press('消息')
  fireEvent.click(await screen.findByRole('tab', { name: '群邀请' }))
  await screen.findByRole('alert')
  vi.useFakeTimers()
  await refresh()
  delete responses['/api/invitations']
  await act(async () => { await vi.advanceTimersByTimeAsync(31000) })
  vi.useRealTimers()
  await screen.findByText('周末看展群')
  expect(screen.getAllByRole('button', { name: '消息' })[0].textContent).toBe('消息1')
})

test('资料和邀请请求挂起时只需等待本人身份，身份失败时保持登录校验', async () => {
  await direct()
  await f.create({ kind: 'topic', title: '私人话题' })
  const pending = delayedResponse()
  const { responses } = mount({
    '/api/me': failed(503), '/api/profile': () => pending.promise, '/api/invitations': () => pending.promise,
    '/api/conversations': async () => Response.json((await f.rooms()).filter(room => room.kind !== 'main')),
  })
  await screen.findByText('请求失败 503')
  expect(screen.queryByText('私人话题')).toBeNull()
  await press('消息')
  expect(screen.queryByText('周末去看展')).toBeNull()
  delete responses['/api/me']
  await press('重试连接')
  await screen.findByText('周末去看展')
})

test.each(['mismatch', 'expired'])('身份无效时终止会话 (%s)', async reason => {
  await direct()
  const { signOut } = mount({ '/api/me': reason === 'expired' ? failed(401) : () => Response.json(f.bob) })
  await waitFor(() => expect(signOut).toHaveBeenCalledOnce())
  await press('消息')
  expect(screen.queryByText('周末去看展')).toBeNull()
})

test.each([403, 404, 410])('会话列表单次 %i 隐藏预览，重试保留本机试用，正式撤权才清理', async status => {
  await direct()
  const topic = await f.create({ kind: 'topic', title: '私人话题' })
  const scope = JSON.stringify([server, info.id, f.alice.id])
  const origin = 'fioly.inline:' + JSON.stringify([scope, topic.id, 'source', 1])
  localStorage.setItem(origin, JSON.stringify({ kind: 'create', id: 'trip' }))
  openDevelopment(scope, undefined, 'trip').save({ origin, prompt: '旅行账本', trial: { amount: '28.50' } })
  const { responses, refresh, remove } = mount()
  await press('消息')
  await screen.findByText('周末去看展')
  responses['/api/conversations'] = failed(status)
  await refresh()
  await screen.findByText('请求失败 ' + status)
  expect(screen.queryByText('私人话题')).toBeNull()
  expect(screen.queryByText('周末去看展')).toBeNull()
  expect(localStorage.getItem(origin)).toBeTruthy()
  expect(openDevelopment(scope, undefined, 'trip').topic.trial).toEqual({ amount: '28.50' })
  delete responses['/api/conversations']
  await press('重试连接')
  await screen.findByText('周末去看展')
  expect(screen.getByText('私人话题')).toBeTruthy()
  expect(openDevelopment(scope, undefined, 'trip').topic.trial).toEqual({ amount: '28.50' })
  responses['/api/conversations'] = failed(503)
  await remove(topic.id)
  await waitFor(() => expect(hasTopic(scope, 'trip')).toBe(false))
  expect(localStorage.getItem(origin)).toBeNull()
  expect(screen.queryByText('私人话题')).toBeNull()
})

test('收到撤权事件后消息页立即移除旧预览，迟到的列表和刷新失败都不能恢复它', async () => {
  const room = await direct()
  const old = await f.rooms()
  const { responses, refresh, remove } = mount()
  await press('消息')
  await screen.findByText('周末去看展')
  const pending = delayedResponse()
  responses['/api/conversations'] = () => pending.promise
  await refresh()
  responses['/api/conversations'] = failed(503)
  await remove(room.id)
  await act(async () => pending.resolve(Response.json(old)))
  expect(screen.queryByText('周末去看展')).toBeNull()
})

test('独立消息列表隐藏非本人成员的会话，410 后清空预览，重新加载后恢复', async () => {
  const { default: Directory } = await import('../../packages/directory/view')
  const room = await direct()
  const other = { ...room, id: 'other', preview: '他人会话', members: room.members.filter(member => member.id !== f.alice.id) }
  let denied = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url)
    if (pathname === '/api/conversations') return denied ? failed(410)() : Response.json([other, ...await f.rooms()])
    return f.app.request(pathname + search, init)
  })
  const api = runtime.createClient(server, 'test', vi.fn(), f.alice.id).api
  const directory = (revision: number) => <Directory mode="messages" api={api} user={f.alice}
    profile={f.services.personal.profile(f.alice)} community={false} revision={revision}
    refresh={vi.fn()} toast={vi.fn()} openRoom={vi.fn()} onClose={vi.fn()} writeCalendar={vi.fn()} />
  const page = render(directory(0))
  await screen.findByText('周末去看展')
  expect(screen.queryByText('他人会话')).toBeNull()
  denied = true
  page.rerender(directory(1))
  await screen.findByRole('alert')
  expect(screen.queryByText('周末去看展')).toBeNull()
  denied = false
  await press('重新加载')
  await screen.findByText('周末去看展')
})
