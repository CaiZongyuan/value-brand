// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Draft, Message } from '../../packages/contracts'
import type { NativeChatAction, NativeChatFrame, NativeChatPlugin } from '../../packages/contracts/native-chat'
import type { NavigationPlugin } from '../../packages/contracts/native-navigation'
import * as lists from '../../packages/light-apps/store'
import { prepareWidget } from '../../packages/light-apps/widgets/engine'
import * as sandbox from '../../packages/light-apps/widgets/sandbox'
import { listWidgets } from '../../packages/light-apps/widgets/store'
import frames from '../../tests/native-chat-frames.json'
import home from '../../tests/native-garden.json'
import voiceFrames from '../../tests/native-voice.json'
import { contextFor } from '../../packages/agent/context'
import { fixture } from '../../packages/messaging/tests/fixture'
import * as runtime from '../../packages/client-runtime'
import * as deviceHost from '../../packages/device-client/host'
import * as bridge from '../mobile/bridge'
import type { MobileSession } from '../mobile/session'
import { draftKey } from './ChatDraft'
import { gardens, sceneForDay, selectedViews } from './gardenScenes'
import { setLocale } from '../../packages/ui/i18n'
import { Workspace } from './Workspace'
import { PersonalMode } from './PersonalMode'
import * as speechServiceModule from './speechService'
import * as transcription from './localTranscription'

const plugin = vi.hoisted(() => ({
  capabilities: vi.fn<NonNullable<NativeChatPlugin['capabilities']>>(),
  addListener: vi.fn<NativeChatPlugin['addListener']>(),
  present: vi.fn<NativeChatPlugin['present']>(),
  update: vi.fn<NativeChatPlugin['update']>(),
  dismiss: vi.fn<NativeChatPlugin['dismiss']>(),
}))
const navigation = vi.hoisted(() => ({
  enabled: false,
  addListener: vi.fn<NavigationPlugin['addListener']>(),
  show: vi.fn<NavigationPlugin['show']>(),
  dismiss: vi.fn<NavigationPlugin['dismiss']>(),
}))
const sessionHost = vi.hoisted(() => ({
  enabled: false,
  openDraft: vi.fn<MobileSession['openDraft']>(),
  saveDraft: vi.fn<MobileSession['saveDraft']>(),
}))
vi.mock('@capacitor/core', async original => {
  const core = await original<typeof import('@capacitor/core')>()
  return {
    ...core,
    Capacitor: { ...core.Capacitor, getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'FiolyChat' || name === 'FiolySession' && sessionHost.enabled ||
        name === 'FiolyNavigation' && navigation.enabled },
    registerPlugin: (name: string) => {
      if (name === 'FiolyChat') return plugin
      if (name === 'FiolyNavigation') return navigation
      if (name === 'FiolySession') return sessionHost
      return core.registerPlugin(name)
    },
  }
})

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))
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
let f: ReturnType<typeof fixture>
let id: string
const agent = createAgent()
function last() {
  const page = plugin.present.mock.calls.at(-1)![0]
  return plugin.update.mock.calls.findLast(([frame]) => frame.pageId === page.pageId)?.[0] ?? page
}
type Payload<T = NativeChatAction> = T extends NativeChatAction ? Omit<T, 'pageId' | 'serial'> : never
function actions() {
  const { pageId } = plugin.present.mock.calls.at(-1)![0]
  const listener = plugin.addListener.mock.calls.at(-1)![1]
  let serial = 0
  return (action: Payload) => {
    listener({ ...action, pageId, serial: ++serial })
  }
}
beforeEach(() => {
  f = fixture()
  id = f.chat.main(f.alice)
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('coarse'), addEventListener() {}, removeEventListener() {},
  }))
  sessionHost.enabled = false
  navigation.enabled = false
  sessionHost.openDraft.mockResolvedValue({ generation: 'login', revision: 0 })
  sessionHost.saveDraft.mockImplementation(async ({ revision }) => ({ revision: revision + 1 }))
  plugin.addListener.mockResolvedValue({ remove: async () => {} })
  plugin.capabilities.mockResolvedValue({ checklist: 1 })
  plugin.present.mockResolvedValue(undefined)
  plugin.update.mockResolvedValue({ resync: false })
  plugin.dismiss.mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  f.chat.close()
  f.db.close()
  setLocale('zh-CN')
  localStorage.clear()
  delete document.documentElement.dataset.theme
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function workspace(garden = false, messageReceipt = false, token = 'test', community = false, inlineApps = false) {
  if (!garden) localStorage.setItem('vb-preset', 'classic')
  const requests: string[] = []
  const sent: Draft[] = []
  const follow = vi.spyOn(runtime, 'follow').mockReturnValue(() => {})
  const notification = vi.spyOn(bridge, 'onNotification').mockReturnValue(() => {})
  const receipt = vi.fn(async () => {})
  const blocked = vi.fn(() => false)
  const approvals = vi.fn<() => unknown[]>(() => [])
  const polls = vi.fn<() => unknown[]>(() => [])
  let user = f.alice
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url)
    requests.push(pathname + search)
    if (pathname === '/api/me') return Response.json(user)
    if (pathname === '/api/community/polls') return Response.json(polls())
    if (pathname === '/api/profile') return Response.json(f.services.personal.profile(user))
    if (pathname === '/api/personal/pending') return Response.json(approvals())
    if (pathname === '/api/personal/attention') return Response.json({ decisions: approvals().length, issues: 0 })
    if (pathname === '/api/personal') return Response.json({
      notifications: { zone: 'Asia/Taipei' }, cards: approvals(), memories: [], skills: [], runs: [], plans: [],
    })
    if (pathname.startsWith('/api/personal/')) return Response.json([])
    if (inlineApps && pathname === '/api/light-apps/model') {
      return Response.json({ text: '<title>旅行记账本</title><label>金额<input name="amount"></label>' })
    }
    if (pathname.endsWith('/messages') && blocked()) return Response.json({}, { status: 403 })
    const headers = new Headers(init.headers)
    headers.set('x-user', user.id)
    const response = await f.app.request(pathname + search, { ...init, headers })
    if (pathname.endsWith('/messages') && init.method === 'POST') {
      sent.push(JSON.parse(String(init.body)))
      await receipt()
    }
    return response
  })
  const app = () => <Workspace session={{ server: 'http://localhost', serverId: 'demo', user, token }}
    info={{ id: 'demo', version: 1, name: 'Test', community, development: true, realtime: null, model: null,
      capabilities: { messageReceipt, ...(inlineApps && { inlineApps, widgetModel: true }) } }}
    signOut={vi.fn()} onPersonal={vi.fn()} />
  const page = render(app())
  function switchAccount() {
    user = f.bob
    page.rerender(app())
  }
  const refresh = () => follow.mock.calls[0][3](new Set(['conversation']))
  return { ...page, requests, sent, receipt, blocked, refresh, notification, approvals, follow, switchAccount, polls }
}

function post(text: string) {
  return f.chat.post(id, { id: 'alice', name: 'alice', kind: 'human' }, text, crypto.randomUUID())
}

const kyoto = (frames as NativeChatFrame[])[2]
const checklistText = kyoto.rows[1].text
const localScope = JSON.stringify(['http://localhost', 'demo', 'alice'])

function nativeGarden() {
  plugin.capabilities.mockResolvedValue({ garden: 1, checklist: 1 })
  return workspace(true)
}

test('the shared garden frame keeps private history off the landing page and carries its draft across both transitions', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('android')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 31, 8))
  f.alice.name = '安然'
  const { sky, left, right, views, weather } = home
  localStorage.setItem('vb-garden:' + localScope, JSON.stringify({ sky, left, right, view: views, weather }))
  const first = post('仅在对话中出现')
  for (let index = 0; index < 50; index++) post('第 ' + index + ' 条')
  const { requests, approvals, sent } = nativeGarden()
  approvals.mockReturnValue([{ id: 'attention' }])
  await waitFor(() => expect(last().home).toEqual(home))
  const landing = last()
  expect(landing).toMatchObject({ garden: true, roomKind: 'main', earlier: false, target: '服务器', rows: [], removed: [] })
  expect(document.querySelector('.garden-landscape, .garden-companion, textarea')).toBeNull()
  expect(plugin.capabilities).toHaveBeenCalledOnce()
  const garden = actions()
  await act(async () => {
    garden({ kind: 'earlier' })
    garden({ kind: 'read', seq: 51 })
    garden({ kind: 'reply', id: first.id })
    garden({ kind: 'garden', op: 'prompt', index: 99 })
    garden({ kind: 'garden', op: 'prompt', index: 1 })
  })
  expect(last().draft).toEqual({ text: home.prompts[1].text, pending: false, retry: false })
  expect(sent).toHaveLength(0)
  approvals.mockReturnValue([])
  await act(async () => {
    garden({ kind: 'edit', text: '周六下午' })
    garden({ kind: 'garden', op: 'prompt', index: 2 })
    garden({ kind: 'garden', op: 'continue' })
    garden({ kind: 'send', text: '过期花园' })
  })
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  const chat = plugin.present.mock.calls[1][0]
  expect(chat.home).toBeUndefined()
  expect(chat.pageId).not.toBe(landing.pageId)
  expect(chat).toMatchObject({ garden: true, earlier: true, ack: 0, draft: { text: '周六下午' } })
  expect(chat.rows).toHaveLength(50)
  expect(requests.some(url => url.endsWith('/read') || url.includes('?before='))).toBe(false)
  const room = actions()
  await act(async () => {
    room({ kind: 'garden', op: 'style' })
    room({ kind: 'edit', text: '周日中午' })
    room({ kind: 'back' })
    room({ kind: 'send', text: '过期对话' })
  })
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(3))
  expect(last()).toMatchObject({ home: { phase: 'morning' }, ack: 0, draft: { text: '周日中午' }, rows: [] })
  expect(requests.filter(url => url.includes('/messages'))).toHaveLength(1)
  expect(sent).toHaveLength(0)
})

test('the garden and inbox keep one native bar and hold the return frame until the garden is presented', async () => {
  navigation.enabled = true
  navigation.addListener.mockResolvedValue({ remove: async () => {} })
  navigation.show.mockResolvedValue({ height: 80 })
  navigation.dismiss.mockResolvedValue(undefined)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 375, 70))
  const skipTransition = vi.fn()
  const start = vi.fn((update: () => Promise<void>) => {
    void Promise.resolve().then(update)
    return { skipTransition, ready: Promise.resolve() }
  })
  Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
  try {
    nativeGarden()
    await waitFor(() => expect(last().home).toBeDefined())
    const garden = actions()
    await act(async () => garden({ kind: 'garden', op: 'light', mode: 'dusk' }))
    const first = navigation.show.mock.calls.at(-1)![0]
    expect(first).toMatchObject({ light: 'dusk', dark: false })
    await act(async () => garden({ kind: 'navigate', tab: 'messages' }))
    await waitFor(() => expect(plugin.dismiss).toHaveBeenCalledOnce())
    const inbox = navigation.show.mock.calls.at(-1)![0]
    expect(inbox).toMatchObject({ pageId: first.pageId, light: 'dusk' })
    expect(inbox.tabs.find(tab => tab.selected)?.id).toBe('messages')
    expect(navigation.show.mock.invocationCallOrder.at(-1)).toBeLessThan(plugin.dismiss.mock.invocationCallOrder[0])
    let mounted!: () => void
    plugin.present.mockReturnValueOnce(new Promise(resolve => { mounted = resolve }))
    await act(async () => navigation.addListener.mock.calls[0][1]({ ...inbox, tab: 'chat' }))
    await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
    expect(start).toHaveBeenCalledOnce()
    expect(skipTransition).not.toHaveBeenCalled()
    await act(async () => mounted())
    expect(skipTransition).toHaveBeenCalledOnce()
    expect(last().home?.phase).toBe('dusk')
    expect(navigation.dismiss).not.toHaveBeenCalled()
    expect(navigation.addListener).toHaveBeenCalledOnce()
  } finally { Reflect.deleteProperty(document, 'startViewTransition') }
})

test('a manual garden light follows the chat and the outgoing tab waits for the destination paint', async () => {
  document.documentElement.dataset.theme = 'dark'
  post('早安')
  nativeGarden()
  await waitFor(() => expect(last().home).toBeDefined())
  const garden = actions()
  await act(async () => garden({ kind: 'garden', op: 'light', mode: 'golden' }))
  expect(last()).toMatchObject({ light: 'golden', dark: false })
  await act(async () => garden({ kind: 'garden', op: 'continue' }))
  await waitFor(() => expect(last().rows[0]?.text).toBe('早安'))
  expect(last()).toMatchObject({ light: 'golden', dark: false })
  const pageId = last().pageId
  await act(async () => actions()({ kind: 'navigate', tab: 'messages' }))
  await waitFor(() => expect(plugin.dismiss).toHaveBeenCalledWith({ pageId, afterPaint: true }))
  expect(document.documentElement.dataset.light).toBe('golden')
})

test('sending from a new garden uses the existing message path once and then displays the main chat', async () => {
  sessionHost.enabled = true
  sessionHost.openDraft.mockResolvedValueOnce({ generation: 'login', revision: 3, value: JSON.stringify({ text: '旧草稿' }) })
  const { sent } = nativeGarden()
  await waitFor(() => expect(last().draft.text).toBe('旧草稿'))
  expect(last().home?.resume).toBeUndefined()
  const garden = actions()
  await act(async () => {
    garden({ kind: 'edit', text: '我的草稿' })
    garden({ kind: 'send', text: '我的草稿' })
    garden({ kind: 'edit', text: '过期' })
    garden({ kind: 'send', text: '重复' })
  })
  await waitFor(() => expect(last().draft).toEqual({ text: '', pending: false, retry: false }))
  expect(last().home).toBeUndefined()
  expect(sent.map(item => item.text)).toEqual(['我的草稿'])
  expect(sessionHost.openDraft).toHaveBeenCalledOnce()
  expect(sessionHost.saveDraft.mock.calls.at(-1)?.[0].value).toBeNull()
  expect(f.calls).toHaveLength(1)
})

test('styling and the assistant profile return to the native garden, and a follow-up locates an older message', async () => {
  const source = post('最早的需求')
  for (let index = 0; index < 51; index++) post('其他消息 ' + index)
  const { requests, approvals, follow } = nativeGarden()
  await waitFor(() => expect(last().home).toBeTruthy())
  const garden = actions()
  await act(async () => {
    garden({ kind: 'edit', text: '未发送' })
    garden({ kind: 'garden', op: 'style' })
    garden({ kind: 'garden', op: 'continue' })
  })
  const picker = await screen.findByRole('dialog', { name: '装扮花园' })
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  const style = await agent.act({ steps: [{ ref: '天气', action: 'setValue', args: ['下雨'] }] })
  expect(style.ok, style.error?.message).toBe(true)
  await userEvent.click(within(picker).getByRole('button', { name: '应用' }))
  await waitFor(() => expect(last().home?.weather).toBe('rain'))
  expect(last().draft.text).toBe('未发送')
  await act(async () => actions()({ kind: 'garden', op: 'profile' }))
  await screen.findByRole('tab', { name: '动态', selected: true })
  await userEvent.click(screen.getByRole('button', { name: '调整助手形象' }))
  await userEvent.click(screen.getByRole('radio', { name: '星芋' }))
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(last().home).toMatchObject({ pet: 'iris', petName: '星芋', weather: 'rain' }))
  const now = Date.now()
  approvals.mockReturnValue([{ id: 'review', kind: 'memory', text: '记住展览偏好', state: 'pending', version: 1,
    updated: now, expires: now + 60000, source: { roomId: id, messageId: source.id, at: now, via: 'chat' } }])
  await act(async () => follow.mock.calls[0][3](new Set(['personal'])))
  await waitFor(() => expect(last().home?.notice).toBe(home.notice))
  await act(async () => actions()({ kind: 'garden', op: 'follow' }))
  await screen.findByRole('tab', { name: '待跟进', selected: true })
  await userEvent.click(await screen.findByRole('button', { name: '查看「记住展览偏好」的原对话' }))
  await waitFor(() => expect(document.activeElement?.id).toBe('vb-message-' + source.id))
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '未发送')
  expect(requests.filter(url => url.includes('?before='))).toHaveLength(1)
  expect(plugin.present).toHaveBeenCalledTimes(3)
})

test('the garden menu and a new topic reuse navigation and isolate drafts on account change', async () => {
  const { switchAccount, sent } = nativeGarden()
  await waitFor(() => expect(last().home).toBeTruthy())
  const garden = actions()
  await act(async () => {
    garden({ kind: 'edit', text: '私人草稿' })
    garden({ kind: 'garden', op: 'topics' })
  })
  await userEvent.click(await screen.findByRole('button', { name: '收起菜单' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  const menu = actions()
  await act(async () => {
    menu({ kind: 'garden', op: 'newTopic' })
    menu({ kind: 'garden', op: 'newTopic' })
  })
  await waitFor(() => expect(last().roomKind).toBe('topic'))
  expect(last().draft.text).toBe('')
  expect((await f.rooms()).filter(room => room.kind === 'topic')).toHaveLength(1)
  await act(async () => actions()({ kind: 'back' }))
  await waitFor(() => expect(last().draft.text).toBe('私人草稿'))
  const old = actions()
  switchAccount()
  await waitFor(() => expect(last().home?.greeting).toContain('bob'))
  await act(async () => {
    old({ kind: 'garden', op: 'newTopic' })
    old({ kind: 'garden', op: 'prompt', index: 0 })
    old({ kind: 'send', text: '旧账号操作' })
  })
  expect(last().draft.text).toBe('')
  expect(JSON.stringify(last())).not.toContain('私人草稿')
  expect(sent).toHaveLength(0)
  expect((await f.rooms(f.bob)).some(room => room.kind === 'topic')).toBe(false)
})

test('native activity wakes a paused cycle on the first edit, and visibility and reduced motion control it', async () => {
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', (query: string) => query.includes('reduced-motion') ? motion : new EventTarget())
  nativeGarden()
  await waitFor(() => expect(last().home?.moving).toBe(true))
  const garden = actions()
  fireEvent.blur(window)
  expect(last().home?.moving).toBe(false)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
  await act(async () => garden({ kind: 'garden', op: 'light', mode: 'cycle' }))
  await act(async () => vi.advanceTimersByTimeAsync(19_999))
  expect(last().home).toMatchObject({ mode: 'cycle', phase: 'night', moving: true })
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(last().home?.moving).toBe(false)
  await act(async () => vi.advanceTimersByTimeAsync(21_600))
  expect(last().home?.phase).toBe('night')
  await act(async () => garden({ kind: 'edit', text: '首个按键' }))
  expect(last()).toMatchObject({ home: { moving: true }, draft: { text: '首个按键' } })
  await act(async () => vi.advanceTimersByTimeAsync(20_000))
  expect(last().home?.moving).toBe(false)
  await act(async () => garden({ kind: 'garden', op: 'wake' }))
  expect(last().home?.moving).toBe(true)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  expect(last().home?.moving).toBe(false)
  await act(async () => garden({ kind: 'garden', op: 'wake' }))
  expect(last().home?.moving).toBe(false)
  hidden.mockRestore()
  fireEvent(document, new Event('visibilitychange'))
  expect(last().home?.moving).toBe(true)
  motion.matches = true
  act(() => { motion.dispatchEvent(new Event('change')) })
  await act(async () => {
    setLocale('en')
    garden({ kind: 'garden', op: 'light', mode: 'golden' })
    garden({ kind: 'garden', op: 'light', mode: 'cycle' })
    garden({ kind: 'garden', op: 'pet' })
  })
  expect(last().home).toMatchObject({ phase: 'golden', mode: 'golden', reduced: true, moving: false,
    greeting: 'Good afternoon, alice', petName: 'Bonbon', hint: 'I’m right here.' })
  await act(async () => vi.advanceTimersByTimeAsync(1150))
  expect(last().home?.hint).toBeUndefined()
  expect(plugin.present).toHaveBeenCalledOnce()
})

test('unread replies open the chat first, and returning to the garden cannot acknowledge them', async () => {
  const reply = f.chat.post(id, { id: 'agent:alice', kind: 'agent', name: 'Vivian' }, '未读回复', 'new')
  const { requests } = nativeGarden()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(last().home).toBeUndefined()
  expect(last().rows).toMatchObject([{ text: '未读回复' }])
  const chat = actions()
  await act(async () => chat({ kind: 'back' }))
  await waitFor(() => expect(last().home).toBeTruthy())
  await act(async () => {
    chat({ kind: 'read', seq: reply.seq })
    actions()({ kind: 'read', seq: reply.seq })
  })
  expect(requests.some(path => path.endsWith('/read'))).toBe(false)
  expect((await f.rooms()).find(room => room.id === id)?.unread).toBe(1)
})

test('the native home follows daily scenery, appearance, and the account’s motion and companion preferences', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 31, 10))
  const key = 'vb-controls:' + localScope + ':agent-controls'
  localStorage.setItem(key, 'on')
  localStorage.setItem(key + ':display', JSON.stringify({ motion: false }))
  localStorage.setItem('vb-companion:' + localScope, JSON.stringify({ enabled: false }))
  const daily = { ...gardens.calm, daily: true, speak: false }
  localStorage.setItem('vb-garden:' + localScope, JSON.stringify(daily))
  document.documentElement.dataset.theme = 'dark'
  post('最近的对话')
  nativeGarden()
  await waitFor(() => expect(last().home).toMatchObject({ phase: 'night', reduced: true, moving: false }))
  expect(last().dark).toBe(true)
  expect(last().home?.pet).toBeUndefined()
  vi.setSystemTime(new Date(2027, 0, 1, 10))
  const { sky, left, right, view, weather } = sceneForDay(daily, new Date())
  fireEvent(window, new Event('pageshow'))
  expect(last().home).toMatchObject({ date: '1月1日 · 星期五', sky, left, right, views: selectedViews(view), weather })
  const garden = actions()
  await act(async () => {
    garden({ kind: 'garden', op: 'pet' })
    garden({ kind: 'garden', op: 'light', mode: 'dusk' })
  })
  expect(last().home).toMatchObject({ phase: 'dusk', moving: false })
  expect(last().home?.hint).toBeUndefined()
  await act(async () => garden({ kind: 'garden', op: 'continue' }))
  await screen.findByText('最近的对话')
  expect(plugin.present).toHaveBeenCalledOnce()
})

test('a pending group invitation stays reachable from the garden and opens the complete confirmation', async () => {
  f.hold()
  f.chat.send(f.alice, id, { text: '邀请 bob 看展', clientMessageId: 'group' })
  await vi.waitFor(() => expect(f.calls).toHaveLength(1))
  const propose = contextFor(f.services, f.calls[0]).tools.find(tool => tool.name === 'propose_group')!
  await propose.execute({ title: '周末看展', memberIds: ['bob'], firstMessage: '周六三点见。' }, new AbortController().signal)
  f.controls[0].finish('请确认')
  await vi.waitFor(async () => expect((await f.messages(id)).at(-1)?.status).toBe('sent'))
  await f.request(f.alice, 'conversations/' + id + '/read', { seq: 2 })
  nativeGarden()
  const invitation = await screen.findByRole('button', { name: '核对建群邀请' })
  await waitFor(() => expect(screen.getByLabelText('输入消息')).toBeTruthy())
  await userEvent.click(invitation)
  await screen.findByRole('button', { name: '确认建群' })
  await waitFor(() => expect(plugin.dismiss.mock.calls.length).toBe(plugin.present.mock.calls.length))
  expect(screen.getByLabelText('输入消息')).toBeTruthy()
})

test('failed garden updates yield to the web garden with its exact draft and style', async () => {
  const { sent } = nativeGarden()
  await waitFor(() => expect(last().home).toBeTruthy())
  const garden = actions()
  await act(async () => garden({ kind: 'garden', op: 'light', mode: 'dusk' }))
  plugin.update.mockRejectedValueOnce(new Error('lost bridge'))
  await act(async () => garden({ kind: 'edit', text: '同步的草稿' }))
  expect(await screen.findByLabelText('输入消息')).toHaveProperty('value', '同步的草稿')
  expect(document.querySelector<HTMLElement>('.garden-landscape')?.dataset.light).toBe('dusk')
  await act(async () => garden({ kind: 'send', text: '迟到' }))
  expect(sent).toHaveLength(0)
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})

test('the native garden add button hands off to the real composer menu and keeps the edited prompt', async () => {
  const { sent } = nativeGarden()
  await waitFor(() => expect(last().home).toBeTruthy())
  const garden = actions()
  await act(async () => {
    garden({ kind: 'garden', op: 'prompt', index: 0 })
    garden({ kind: 'edit', text: '想带朋友看展' })
    garden({ kind: 'compose', tool: 'add' })
  })
  await screen.findByRole('menuitem', { name: '添加附件' })
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  await userEvent.keyboard('{Escape}')
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '想带朋友看展')
  expect(sent).toHaveLength(0)
})

function currentChecklist() {
  const page = plugin.present.mock.calls.at(-1)?.[0]
  const changes = plugin.update.mock.calls.map(([frame]) => frame).filter(frame => frame.pageId === page?.pageId)
  const row = [page, ...changes].flatMap(frame => frame?.rows ?? []).findLast(item => item.checklist)
  if (row?.checklist?.state !== 'ready') throw new Error('No interactive checklist yet')
  return { id: row.id, ...row.checklist }
}

test('a native Kyoto reply can be edited and saved exactly once, then reopened offline through the shared library', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('android')
  f.services.respond = async () => checklistText
  const { sent, requests, refresh, unmount } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => chat({ kind: 'send', text: kyoto.rows[0].text }))
  await waitFor(async () => expect((await f.messages(id)).at(-1)?.text).toBe(checklistText))
  await act(async () => refresh())
  const list = await waitFor(currentChecklist)
  expect(list).toMatchObject({ title: '京都行李', items: [{ text: '护照', checked: false }, { text: '雨伞' }] })
  const command = { kind: 'checklist' as const, id: list.id, revision: list.revision }
  const save = vi.spyOn(lists, 'saveList')
  await act(async () => {
    chat({ ...command, op: 'check', itemId: list.items[0].id, checked: true })
    chat({ ...command, op: 'draft', text: '充电' })
    chat({ ...command, op: 'add', text: '充电器' })
    chat({ ...command, op: 'remove', itemId: list.items[1].id })
    chat({ ...command, op: 'draft', text: '未提交内容' })
    chat({ ...command, op: 'save' })
    chat({ ...command, op: 'save' })
  })
  await waitFor(() => expect(currentChecklist()).toMatchObject({
    saved: true, pending: false, draft: '未提交内容', items: [{ text: '护照', checked: true }, { text: '充电器' }],
  }))
  expect(save.mock.calls.filter(([, value]) => value.saved)).toHaveLength(1)
  expect(plugin.dismiss).not.toHaveBeenCalled()
  expect(plugin.capabilities).toHaveBeenCalledOnce()
  expect(sent.map(message => message.text)).toEqual([kyoto.rows[0].text])
  expect(requests.some(path => path.includes('/light-apps'))).toBe(false)
  expect((await f.messages(id)).at(-1)?.text).toBe(checklistText)
  unmount()
  vi.stubGlobal('fetch', vi.fn())
  const { LocalApps } = await import('../../packages/light-apps/view')
  render(<LocalApps scope={localScope} />)
  await screen.findByRole('button', { name: /打开「京都行李」/ })
  const result = await agent.act({ steps: [{ ref: '打开「京都行李」', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  expect((await screen.findByRole('checkbox', { name: /护照/ })).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByDisplayValue('未提交内容')).toBeTruthy()
  expect(screen.getByText('充电器')).toBeTruthy()
  expect(await lists.listApps(localScope)).toHaveLength(1)
  expect(fetch).not.toHaveBeenCalled()
})

test('another device opts in locally, rejects stale edits after a competing write and ignores old pages', async () => {
  f.services.respond = async () => checklistText
  f.chat.send(f.alice, id, { text: kyoto.rows[0].text, clientMessageId: 'elsewhere' })
  const reply = await vi.waitFor(async () => {
    const row = (await f.messages(id)).at(-1)!
    expect(row.text).toBe(checklistText)
    return row
  })
  const key = JSON.stringify([id, reply.id])
  const { switchAccount } = workspace()
  await waitFor(() => expect(last().rows.at(-1)?.checklist).toEqual({ state: 'available' }))
  const chat = actions()
  expect(await lists.openList(localScope, key)).toBeUndefined()
  await act(async () => chat({ kind: 'checklist', id: reply.id, op: 'use' }))
  const list = await waitFor(currentChecklist)
  const value = await lists.openList(localScope, key)
  await act(async () => { await lists.saveList(localScope, { ...value!, draft: '新草稿' }) })
  await waitFor(() => expect(currentChecklist().draft).toBe('新草稿'))
  const command = { kind: 'checklist' as const, id: list.id, op: 'draft' as const, text: '过期输入' }
  await act(async () => chat({ ...command, revision: list.revision }))
  const revision = currentChecklist().revision
  switchAccount()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  await act(async () => chat({ ...command, revision }))
  expect((await lists.openList(localScope, key))?.draft).toBe('新草稿')
  expect(JSON.stringify(last())).not.toContain('新草稿')
})

test('failed local checklist storage keeps the edit for retry without duplicating a saved list', async () => {
  f.chat.post(id, { id: 'agent:alice', name: 'Vivian', kind: 'agent' }, checklistText, 'packing')
  workspace()
  const list = await waitFor(currentChecklist)
  const chat = actions()
  const command = { kind: 'checklist' as const, id: list.id, revision: list.revision }
  vi.spyOn(lists, 'saveList').mockRejectedValueOnce(new Error('quota'))
  await act(async () => chat({ ...command, op: 'save' }))
  await waitFor(() => expect(currentChecklist()).toMatchObject({ error: 'save', saved: false }))
  expect(await lists.listApps(localScope)).toHaveLength(0)
  await act(async () => chat({ ...command, op: 'retry' }))
  await waitFor(() => expect(currentChecklist()).toMatchObject({ saved: true, pending: false }))
  expect(await lists.listApps(localScope)).toHaveLength(1)
})

test('old native hosts fall back to the accessible web editor for checklists', async () => {
  plugin.capabilities.mockRejectedValueOnce(new Error('unimplemented'))
  f.chat.post(id, { id: 'agent:alice', name: 'Vivian', kind: 'agent' }, checklistText, 'legacy')
  workspace()
  await screen.findByRole('checkbox', { name: /护照/ }, { timeout: 4000 })
  expect(plugin.capabilities).toHaveBeenCalledOnce()
  expect(plugin.present.mock.calls.some(([frame]) => frame.rows.some(row => row.checklist))).toBe(false)
})

async function openFromMessages(name: RegExp) {
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => actions()({ kind: 'navigate', tab: 'messages' }))
  await userEvent.click(await screen.findByRole('button', { name }, { timeout: 4000 }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  return actions()
}

async function joinGroup() {
  const room = await f.create({ kind: 'group', title: '看展群', delegateId: 'agent:bob',
    memberIds: ['alice', 'agent:alice'], firstMessage: '入群前内容' }, f.bob)
  await f.decide(f.alice, 'alice')
  await f.decide(f.alice, 'agent:alice')
  return room.id
}

test('message tabs and human direct chat share the real inbox, badge and read path', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('android')
  const direct = await f.create({ kind: 'direct', peerId: f.alice.id }, f.bob)
  f.chat.send(f.bob, direct.id, { text: '未读内容', clientMessageId: 'bob-1' })
  sessionHost.enabled = true
  const { requests, sent, listen } = voiceWorkspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(last().roomKind).toBe('main')
  expect(last().tabs).toEqual([
    { id: 'chat', label: '助手', selected: true, unread: 0 },
    { id: 'messages', label: '消息', selected: false, unread: 1 },
    { id: 'apps', label: '应用', selected: false, unread: 0 },
    { id: 'me', label: '我的', selected: false, unread: 0 },
  ])
  const main = actions()
  await act(async () => main({ kind: 'navigate', tab: 'services' }))
  expect(plugin.dismiss).not.toHaveBeenCalled()
  expect(last().ack).toBe(1)
  await act(async () => {
    main({ kind: 'navigate', tab: 'messages' })
    main({ kind: 'send', text: '旧页面' })
  })
  await userEvent.click(await screen.findByRole('button', { name: /bob.*未读内容/ }, { timeout: 4000 }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(last()).toMatchObject({ title: 'bob', roomKind: 'direct', target: '', rows: [{ text: '未读内容', mine: false }] })
  expect(last()).not.toHaveProperty('automatic')
  expect(last().rows[0]).not.toHaveProperty('narration')
  expect(last().tabs?.find(tab => tab.selected)?.id).toBe('messages')
  expect(sessionHost.openDraft).toHaveBeenCalledOnce()
  const chat = actions()
  await act(async () => {
    chat(press)
    chat({ kind: 'compose', tool: 'call' })
    chat({ kind: 'read', seq: 1 })
    chat({ kind: 'read', seq: 1 })
    chat({ kind: 'send', text: '收到' })
  })
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(listen).not.toHaveBeenCalled()
  expect(sent[0]).toMatchObject({ text: '收到', mentions: [] })
  expect(sent[0].execution).toBeUndefined()
  expect(f.calls).toHaveLength(0)
  await waitFor(() => expect(last().tabs?.find(tab => tab.id === 'messages')?.unread).toBe(0), { timeout: 3000 })
  expect(requests.filter(url => url.endsWith('/read'))).toHaveLength(1)
  await act(async () => chat({ kind: 'full' }))
  expect(screen.getByRole('button', { name: '返回消息' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '打开原生对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(3))
  await act(async () => actions()({ kind: 'back' }))
  await screen.findByRole('heading', { name: '消息' })
  expect(plugin.dismiss).toHaveBeenCalledTimes(3)
})

test('group messages use membership history and named speakers, then @ opens the structured picker', async () => {
  const group = await joinGroup()
  f.chat.post(group, { id: 'agent:alice', kind: 'agent', name: 'Vivian' }, '本人的回复', 'mine')
  f.chat.post(group, { id: 'agent:bob', kind: 'agent', name: 'Vivian' }, '另一位回复', 'other')
  const { sent } = workspace()
  const chat = await openFromMessages(/看展群/)
  expect(last()).toMatchObject({ roomKind: 'group', title: '看展群', target: '', rows: [
    { name: 'Vivian · 我的助手', text: '本人的回复' }, { name: 'Vivian · bob的助手', text: '另一位回复' },
  ] })
  await act(async () => chat({ kind: 'send', text: '普通消息' }))
  await waitFor(() => expect(last().draft.pending).toBe(false))
  expect(sent).toHaveLength(1)
  expect(f.calls).toHaveLength(0)
  await act(async () => {
    chat({ kind: 'edit', text: '哪场有票？@' })
    chat({ kind: 'send', text: '哪场有票？@' })
  })
  const choice = await screen.findByText('Vivian · bob的助手 · AI')
  expect(sent).toHaveLength(1)
  expect(screen.getByLabelText('输入消息', { selector: 'textarea' })).toBe(document.activeElement)
  await userEvent.click(choice)
  expect(screen.getByRole('button', { name: '移除提及 Vivian · bob的助手' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '发送' }))
  await waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[1]).toMatchObject({ text: '哪场有票？', mentions: ['agent:bob'] })
  expect(f.calls.map(call => call.agent.id)).toEqual(['agent:bob'])
  expect(screen.getByRole('button', { name: '协作' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '群成员' })).toBeTruthy()
})

test('group controls reject other senders’ runs and revocation invalidates all old actions', async () => {
  const group = await joinGroup()
  f.hold()
  f.chat.send(f.bob, group, { text: '他人的问题', mentions: ['agent:bob'], clientMessageId: 'bob' })
  const { requests, sent, follow } = workspace()
  const chat = await openFromMessages(/看展群/)
  const answer = last().rows.at(-1)!
  expect(answer).toMatchObject({ canStop: false, canRegenerate: false, status: 'streaming' })
  await act(async () => chat({ kind: 'stop', id: answer.id }))
  expect(requests.some(path => path.endsWith('/stop'))).toBe(false)
  await f.request(f.alice, 'conversations/' + group + '/leave', {})
  await act(async () => follow.mock.calls[0][3](new Set(['removed']), new Map([['removed', new Set([group])]])))
  await screen.findByRole('heading', { name: '消息' })
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
  await act(async () => chat({ kind: 'send', text: '迟到' }))
  expect(sent).toHaveLength(0)
  expect(screen.queryByText('他人的问题')).toBeNull()
})

test('replying to an assistant in a group targets just that speaker and grants control of the resulting run', async () => {
  const group = await joinGroup()
  const original = f.chat.post(group, { id: 'agent:bob', kind: 'agent', name: 'Vivian' }, '资料', 'original')
  f.hold()
  const { sent } = workspace()
  const chat = await openFromMessages(/看展群/)
  await act(async () => {
    chat({ kind: 'reply', id: original.id })
    chat({ kind: 'send', text: '请继续' })
  })
  await waitFor(() => expect(plugin.update.mock.calls.some(([frame]) => frame.rows.some(row => row.canStop))).toBe(true))
  expect(sent).toMatchObject([{ text: '请继续', replyTo: original.id, mentions: [] }])
  expect(f.calls.map(run => run.agent.id)).toEqual(['agent:bob'])
  const reply = (await f.messages(group)).at(-1)!
  await act(async () => chat({ kind: 'stop', id: reply.id }))
  expect(f.controls[0].signal.aborted).toBe(true)
})

test('revocation discovered while sending leaves the group and discards late commands', async () => {
  const group = await joinGroup()
  const { sent } = workspace()
  const chat = await openFromMessages(/看展群/)
  await f.request(f.alice, 'conversations/' + group + '/leave', {})
  await act(async () => chat({ kind: 'send', text: '已撤权' }))
  await screen.findByRole('heading', { name: '消息' })
  await act(async () => chat({ kind: 'send', text: '迟到' }))
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
  expect(sent).toHaveLength(1)
  expect((await f.messages(group, f.bob)).some(row => row.text === '已撤权')).toBe(false)
})

test('a community poll reveals the full page while voting is available', async () => {
  const group = await joinGroup()
  const message = f.chat.send(f.bob, group, { text: '群投票', clientMessageId: 'poll' })
  const { polls, follow } = workspace(false, false, 'test', true)
  await openFromMessages(/看展群/)
  expect(last().tabs?.find(tab => tab.id === 'services')).toMatchObject({ label: '服务', selected: false })
  polls.mockReturnValue([{ id: 'poll', messageId: message.id, roomId: group, creatorId: 'bob', question: '哪天？',
    options: ['周六', '周日'], closesAt: Date.now() + 60000, closed: false, counts: [0, 0], myChoice: null,
    myVersion: 0, canClose: false, eligible: true }])
  await act(async () => follow.mock.calls[0][3](new Set(['poll'])))
  await screen.findByRole('button', { name: '投给 周六 · 哪天？' }, { timeout: 4000 })
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('输入消息')).toBeTruthy()
})

test('an access denial removes cached group history and a rejoin starts at the new membership boundary', async () => {
  const group = await joinGroup()
  for (let i = 0; i < 4; i++) f.chat.send(f.bob, group, { text: '旧内容' + i, clientMessageId: 'prior-' + i })
  const { refresh, follow, requests } = workspace()
  const old = await openFromMessages(/看展群/)
  const room = 'conversations/' + group
  await f.request(f.alice, room + '/leave', {})
  await act(async () => refresh())
  await screen.findByRole('heading', { name: '消息' })
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
  f.chat.send(f.bob, group, { text: '退出期间', clientMessageId: 'outside' })
  await f.request(f.bob, room + '/invite', { memberIds: ['alice'] })
  await f.decide(f.alice, 'alice')
  f.chat.send(f.bob, group, { text: '新内容', clientMessageId: 'now' })
  await act(async () => follow.mock.calls[0][3](new Set()))
  await userEvent.click(await screen.findByRole('button', { name: /看展群.*新内容/ }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(3))
  const frame = plugin.present.mock.calls[2][0]
  expect(frame.rows).toMatchObject([{ text: '新内容' }])
  expect(requests.filter(url => url.includes(room + '/messages')).at(-1)).toBe('/api/' + room + '/messages?limit=50')
  await act(async () => old({ kind: 'edit', text: '过期草稿' }))
  expect(last().draft.text).toBe('')
})

test('returning from a group via the assistant tab restores the garden and its own draft', async () => {
  await joinGroup()
  post('主对话内容')
  workspace(true)
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const resume = await screen.findByRole('button', { name: '继续主对话' }, { timeout: 4000 })
  await user.type(screen.getByLabelText('输入消息'), '主草稿')
  await user.click(resume)
  const group = await openFromMessages(/看展群/)
  await act(async () => {
    group({ kind: 'edit', text: '群草稿' })
    group({ kind: 'navigate', tab: 'chat' })
  })
  await screen.findByRole('button', { name: '继续主对话' })
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '主草稿')
  expect(plugin.present).toHaveBeenCalledTimes(2)
  await user.click(screen.getAllByRole('button', { name: '消息' })[0])
  await user.click(await screen.findByRole('button', { name: /看展群/ }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(3))
  expect(last()).toMatchObject({ roomKind: 'group', ack: 0, draft: { text: '群草稿' } })
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
})

test('compose add uses the existing English menu and keeps its draft on keyboard dismissal and re-entry', async () => {
  setLocale('en')
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const { sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const old = actions()
  await act(async () => {
    old({ kind: 'edit', text: 'Travel budget' })
    old({ kind: 'compose', tool: 'add' })
    old({ kind: 'send', text: 'late' })
  })
  expect(await screen.findByRole('menuitem', { name: 'Attach files' })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: 'Create app' })).toBeTruthy()
  expect(screen.getByLabelText('Message')).toHaveProperty('value', 'Travel budget')
  expect(agent.snapshot().some(control => control.label === 'Add to conversation')).toBe(true)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(screen.getByRole('button', { name: 'Add to conversation' }).getAttribute('aria-expanded')).toBe('false')
  await user.click(await screen.findByRole('button', { name: 'Open native chat' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  await act(async () => old({ kind: 'compose', tool: 'destination' }))
  expect(last().draft.text).toBe('Travel budget')
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  expect(sent).toHaveLength(0)
})

test('compose voice switches to hold-to-talk with the draft and reply intact and waits for a gesture', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('android')
  const listen = vi.spyOn(transcription, 'listen')
  const original = post('周末')
  const { sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const actOn = actions()
  await act(async () => {
    actOn({ kind: 'reply', id: original.id })
    actOn({ kind: 'compose', tool: 'call' })
    actOn({ kind: 'edit', text: '周六下午' })
    actOn({ kind: 'compose', tool: 'call' })
  })
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => actOn({ kind: 'compose', tool: 'voice' }))
  expect(await screen.findByRole('button', { name: '按住说话' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '编辑草稿' }).textContent).toBe('周六下午')
  expect(screen.getByRole('button', { name: '取消引用' })).toBeTruthy()
  expect((await agent.act({ steps: [{ ref: '按住说话', action: 'press' }] })).ok).toBe(false)
  expect(listen).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '切换键盘输入' }))
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '周六下午')
  await userEvent.click(screen.getByRole('button', { name: '打开原生对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(last().draft).toMatchObject({ text: '周六下午', replyTo: original.id })
  expect(sent).toHaveLength(0)
})

type MockNeuTtsClip = {
  text: string
  emit: (type: speechServiceModule.ClipEvent) => void
  onstart?: (event: Event) => void
  onend?: (event: Event) => void
  onerror?: (event: Event) => void
}

function voiceDevice() {
  const osSpeak = vi.fn()
  vi.stubGlobal('speechSynthesis', { speak: osSpeak, cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(),
    getVoices: () => [{ localService: true, lang: 'en-US' }, { localService: true, lang: 'zh-CN' }] })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  const speak = vi.fn<(clip: MockNeuTtsClip) => void>()
  const cancel = vi.fn()
  const pause = vi.fn()
  const resume = vi.fn()
  const neuTts: speechServiceModule.VoiceService = {
    onDevice: true,
    prepare: vi.fn(),
    list: vi.fn(async () => []),
    add: vi.fn(async () => ({ id: 'katy', name: 'Katy' })),
    remove: vi.fn(async () => {}),
    stream: vi.fn(async () => {}),
    openClip(input, emit) {
      let started = false
      let pausedState = false
      const clip: MockNeuTtsClip = {
        text: input.text,
        emit,
        onstart: () => emit('playing'),
        onend: () => emit('ended'),
        onerror: () => emit('error'),
      }
      speak(clip)
      return {
        ready: Promise.resolve(),
        pause(value: boolean) {
          if (!started) {
            started = true
            return
          }
          if (value && !pausedState) {
            pausedState = true
            pause()
          } else if (!value && pausedState) {
            pausedState = false
            resume()
          }
        },
        stop() { cancel() },
        watchLevel: () => () => {},
      }
    },
  }
  vi.spyOn(speechServiceModule, 'voiceService').mockReturnValue(neuTts)
  const listen = vi.spyOn(transcription, 'listen').mockResolvedValue(() => {})
  return Object.assign(listen, { synth: { speak, cancel, pause, resume, osSpeak } })
}

function voiceWorkspace(garden = false, autoRead = false) {
  if (autoRead) {
    localStorage.setItem('vb-voice:' + localScope, JSON.stringify({ automatic: true, speaker: 'katy' }))
  }
  const listen = voiceDevice()
  plugin.capabilities.mockResolvedValue({ checklist: 1, garden: 1, voice: 1 })
  return { ...workspace(garden), listen, synth: listen.synth }
}

const press = { kind: 'dictate', op: 'start', id: 'capture-1', start: 0, end: 0 } as const

test.each([1, undefined])('reopening the native chat after stopping auto-read in the full editor stays quiet (voice=%s)', async version => {
  const { synth, sent } = voiceWorkspace(false, true)
  plugin.capabilities.mockResolvedValue({ voice: version })
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(last().automatic).toBe(version === 1 ? true : undefined)
  await act(async () => actions()({ kind: 'full' }))
  await userEvent.type(screen.getByLabelText('输入消息'), '周末看展')
  await userEvent.click(screen.getByRole('button', { name: '发送' }))
  await waitFor(() => expect(synth.speak).toHaveBeenCalledOnce())
  expect(synth.osSpeak).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: /停止朗读/ }))
  expect(synth.cancel).toHaveBeenCalledOnce()
  await userEvent.click(screen.getByRole('button', { name: '打开原生对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(plugin.capabilities).toHaveBeenCalledTimes(2)
  expect(sent).toHaveLength(1)
  expect(synth.speak).toHaveBeenCalledOnce()
})

test('a reply still streaming when the native chat reopens is automatically read once upon completion', async () => {
  f.hold()
  const { synth, refresh } = voiceWorkspace(false, true)
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => actions()({ kind: 'full' }))
  await userEvent.type(screen.getByLabelText('输入消息'), '看展')
  await userEvent.click(screen.getByRole('button', { name: '发送' }))
  await screen.findByRole('button', { name: '停止生成' })
  await userEvent.click(screen.getByRole('button', { name: '打开原生对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(synth.speak).not.toHaveBeenCalled()
  await act(async () => {
    f.controls[0].finish('周六有花展。')
    await f.messages(id)
    refresh()
  })
  await waitFor(() => expect(synth.speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '周六有花展。' })))
  expect(synth.osSpeak).not.toHaveBeenCalled()
})

test('a permission prompt that blurs the visible window still reports dictation denial when it returns', async () => {
  const { listen, sent } = voiceWorkspace()
  let deny!: () => void
  listen.mockImplementationOnce(() => new Promise((_, reject) => {
    deny = () => reject(new DOMException('blocked', 'NotAllowedError'))
  }))
  await waitFor(() => expect(last().automatic).toBe(false))
  const actOn = actions()
  await act(async () => actOn(press))
  expect(last().voice?.phase).toBe('preparing')
  fireEvent.blur(window)
  fireEvent.focus(window)
  await act(async () => deny())
  expect(last().voice).toBeUndefined()
  expect(sent).toHaveLength(0)
  expect(last()).toMatchObject({ error: expect.stringContaining('麦克风权限') })
})

test('a visible microphone permission prompt allows a call to start after focus returns, but backgrounding cancels it', async () => {
  const { listen, sent } = voiceWorkspace(true)
  let grant!: () => void
  listen.mockImplementation(() => new Promise(resolve => { grant = () => resolve(() => {}) }))
  await waitFor(() => expect(last().home).toBeTruthy())
  const actOn = actions()
  await act(async () => actOn({ kind: 'compose', tool: 'call' }))
  const call = last().voice!
  expect(call.phase).toBe('preparing')
  fireEvent.blur(window)
  fireEvent.focus(window)
  await act(async () => grant())
  expect(listen.mock.calls[0][1].signal.aborted).toBe(false)
  expect(last().voice).toMatchObject({ id: call.id, mode: 'live', phase: 'listening' })
  await act(async () => actOn({ kind: 'call', op: 'end', id: call.id }))
  await act(async () => actOn({ kind: 'compose', tool: 'call' }))
  fireEvent.blur(window)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  hidden.mockRestore()
  fireEvent(document, new Event('visibilitychange'))
  fireEvent.focus(window)
  await act(async () => grant())
  expect(listen.mock.calls[1][1].signal.aborted).toBe(true)
  expect(last().voice).toBeUndefined()
  expect(sent).toHaveLength(0)
})

test.each(['stop', 'end', 'error'])('a late %s for the previous reply cannot cancel a new narration queued in the same batch', async event => {
  const assistant = { id: 'agent:alice', kind: 'agent' as const, name: 'Vivian' }
  const first = f.chat.post(id, assistant, '第一条。', 'first')
  const second = f.chat.post(id, assistant, '第二条。', 'second')
  const { synth } = voiceWorkspace()
  await waitFor(() => expect(last().rows[1]?.narration).toBe('idle'))
  const actOn = actions()
  await act(async () => actOn({ kind: 'narrate', op: 'start', id: first.id }))
  expect(synth.speak).toHaveBeenCalledOnce()
  const output = vi.mocked(synth.speak).mock.calls[0][0]
  await act(async () => {
    actOn({ kind: 'narrate', op: 'start', id: second.id })
    if (event === 'stop') actOn({ kind: 'narrate', op: 'stop', id: first.id })
    else if (event === 'error') output.onerror?.(new Event('error') as SpeechSynthesisErrorEvent)
    else output.onend?.(new Event('end') as SpeechSynthesisEvent)
  })
  expect(last().ack).toBe(event === 'stop' ? 3 : 2)
  expect(last().error).toBeUndefined()
  expect(last().rows).toMatchObject([{ id: first.id, narration: 'idle' }, { id: second.id, narration: 'playing' }])
  expect(vi.mocked(synth.speak).mock.calls.map(([item]) => item.text)).toEqual(['第一条。', '第二条。'])
})

test('a garden dictation cannot overwrite a draft whose native write conflicted during capture', async () => {
  sessionHost.enabled = true
  sessionHost.openDraft.mockResolvedValueOnce({ generation: 'login', revision: 2 })
  let conflict!: () => void
  sessionHost.saveDraft.mockImplementationOnce(() => new Promise(resolve => {
    conflict = () => resolve({ revision: 6 })
  }))
  const { listen, sent } = voiceWorkspace(true)
  await waitFor(() => expect(last().home).toBeTruthy())
  const actOn = actions()
  await act(async () => actOn({ kind: 'edit', text: '保留草稿' }))
  await waitFor(() => expect(sessionHost.saveDraft).toHaveBeenCalledOnce())
  await act(async () => actOn({ ...press, start: 4, end: 4 }))
  await act(async () => conflict())
  await act(async () => {
    actOn({ kind: 'dictate', id: press.id, op: 'edit' })
    listen.mock.calls[0][1].finish('晚到的内容')
  })
  expect(last().draft.text).toBe('保留草稿')
  expect(last().error).toBeTruthy()
  expect(sessionHost.saveDraft).toHaveBeenCalledOnce()
  expect(sent).toHaveLength(0)
})

test('ending the first completed garden voice turn shows the main conversation without replaying captions', async () => {
  const { listen, synth, sent } = voiceWorkspace(true)
  await waitFor(() => expect(last().home).toBeTruthy())
  const actOn = actions()
  await act(async () => actOn({ kind: 'compose', tool: 'call' }))
  const callId = last().voice!.id
  const input = listen.mock.calls[0][1]
  await act(async () => input.update('聊聊周末', '', true))
  await waitFor(() => expect(last().voice?.reply).toBe('回复 聊聊周末'))
  const output = vi.mocked(synth.speak).mock.calls[0][0]
  await act(async () => output.onend?.(new Event('end') as SpeechSynthesisEvent))
  await act(async () => actOn({ kind: 'call', id: callId, op: 'end' }))
  await waitFor(() => expect(last().home).toBeUndefined(), { timeout: 2000 })
  expect(last().voice).toBeUndefined()
  expect(input.signal.aborted).toBe(true)
  expect(sent).toHaveLength(1)
  expect(synth.speak).toHaveBeenCalledOnce()
  await act(async () => actions()({ kind: 'compose', tool: 'call' }))
  await act(async () => {
    input.update('旧字幕', '', true)
    output.onstart?.(new Event('start') as SpeechSynthesisEvent)
  })
  expect(last().voice?.id).not.toBe(callId)
  expect(last().voice).toMatchObject({ phase: 'listening', preview: '', speaking: false })
  expect(last().voice?.sent).toBeUndefined()
  expect(last().voice?.reply).toBeUndefined()
})

test('entering personal mode discards late callbacks from the workspace microphone and native page', async () => {
  const { rerender, listen, sent } = voiceWorkspace(true)
  await waitFor(() => expect(last().home).toBeTruthy())
  const actOn = actions()
  await act(async () => actOn(press))
  await act(async () => actOn({ kind: 'dictate', op: 'send', id: press.id }))
  const input = listen.mock.calls[0][1]
  rerender(<PersonalMode scope={'vb.personal:' + localScope} instance="http://localhost" onExit={vi.fn()} />)
  expect(input.signal.aborted).toBe(true)
  await act(async () => {
    input.finish('旧语音')
    actOn({ kind: 'send', text: '旧页面' })
  })
  expect(screen.getByRole('button', { name: '返回实例' })).toBeTruthy()
  expect(sent).toHaveLength(0)
  expect(localStorage.getItem(draftKey('http://localhost', 'demo', f.alice.id, id))).toBeNull()
})

test('native dictation accepts one early release on the garden and sends the final result exactly once', async () => {
  const { listen, sent } = voiceWorkspace(true)
  let ready!: () => void
  listen.mockImplementationOnce((_language, input) => new Promise(resolve => {
    ready = () => resolve(() => {
      input.finish('最终文字')
      input.finish('迟到文字')
    })
  }))
  await waitFor(() => expect(last().home).toBeTruthy())
  expect(last().automatic).toBe(false)
  const actOn = actions()
  await act(async () => {
    actOn(press)
    actOn(press)
    actOn({ kind: 'dictate', op: 'cancel', id: 'old' })
    actOn({ kind: 'dictate', op: 'send', id: press.id })
    actOn({ kind: 'dictate', op: 'edit', id: press.id })
  })
  expect(last().voice).toMatchObject({ id: press.id, mode: 'dictate', phase: 'finishing' })
  expect(listen).toHaveBeenCalledOnce()
  expect(sent).toHaveLength(0)
  await act(async () => ready())
  await waitFor(() => expect(sent.map(draft => draft.text)).toEqual(['最终文字']))
  expect(last().voice).toBeUndefined()
  expect(last().home).toBeUndefined()
  expect(listen.mock.calls[0][1].signal.aborted).toBe(true)
  expect(plugin.present).toHaveBeenCalledTimes(2)
})

test('native dictation projects the shared sample and replaces a UTF-16 selection without sending a quoted draft', async () => {
  const original = post('出处')
  const { listen, sent } = voiceWorkspace()
  listen.mockImplementation(async (_lang, input) => () => input.finish('周末去看展'))
  await waitFor(() => expect(last().automatic).toBe(false))
  const actOn = actions()
  await act(async () => {
    actOn({ kind: 'edit', text: '🌷下午见' })
    actOn({ kind: 'reply', id: original.id })
    actOn({ ...press, start: 1, end: 2 })
    actOn({ ...press, end: 20 })
    actOn({ ...press, start: 2, end: 4 })
  })
  expect(listen).toHaveBeenCalledOnce()
  const input = listen.mock.calls[0][1]
  await act(async () => {
    input.update('周末', '去看展')
    input.level?.(0.26)
  })
  await waitFor(() => expect(last().voice).toEqual(voiceFrames[0]))
  expect(last().draft.text).toBe('🌷下午见')
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => actOn({ kind: 'dictate', op: 'send', id: press.id }))
  expect(last().draft).toMatchObject({ text: '🌷周末去看展见', replyTo: original.id })
  expect(last().voice).toBeUndefined()
  await act(async () => {
    actOn(press)
    input.finish('过期识别')
    actOn({ kind: 'edit', text: '' })
    actOn({ ...press, id: 'quote' })
    actOn({ kind: 'dictate', op: 'send', id: 'quote' })
  })
  expect(listen).toHaveBeenCalledTimes(2)
  expect(last().draft).toMatchObject({ text: '周末去看展', replyTo: original.id })
  expect(sent).toHaveLength(0)
  expect(plugin.dismiss).not.toHaveBeenCalled()
})

test('native dictation survives denial, cancels on blur and ignores cancelled, edited and previous account captures', async () => {
  const { listen, sent, switchAccount } = voiceWorkspace()
  listen.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
  await waitFor(() => expect(last().automatic).toBe(false))
  const actOn = actions()
  await act(async () => actOn(press))
  expect(last().error).toContain('麦克风权限')
  expect(last().voice).toBeUndefined()
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => {
    actOn({ ...press, id: 'cancelled' })
    actOn({ kind: 'dictate', id: 'cancelled', op: 'cancel' })
    actOn({ ...press, id: 'blurred' })
  })
  expect(last().voice?.id).toBe('blurred')
  fireEvent.blur(window)
  expect(last().voice).toBeUndefined()
  await act(async () => {
    actOn({ ...press, id: 'edited' })
    actOn({ kind: 'edit', text: '保留手工输入' })
  })
  expect(last().draft.text).toBe('保留手工输入')
  await act(async () => actOn({ ...press, id: 'switch' }))
  switchAccount()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(listen).toHaveBeenCalledTimes(5)
  await act(async () => {
    for (const [, input] of listen.mock.calls) {
      expect(input.signal.aborted).toBe(true)
      input.finish('过期识别')
    }
    actOn({ kind: 'dictate', id: 'switch', op: 'send' })
  })
  expect(last().draft.text).toBe('')
  expect(sent).toHaveLength(0)
})

test('native navigation cancels a released capture before any late callback can send it', async () => {
  const { listen, sent } = voiceWorkspace()
  await waitFor(() => expect(last().automatic).toBe(false))
  const actOn = actions()
  await act(async () => actOn(press))
  const input = listen.mock.calls[0][1]
  await act(async () => {
    actOn({ kind: 'dictate', op: 'send', id: press.id })
    actOn({ kind: 'full' })
    input.finish('迟到的最终文字')
  })
  expect(input.signal.aborted).toBe(true)
  expect(sent).toHaveLength(0)
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '')
})

test('native garden live calls keep one page and microphone, speak only this turn, and support mute, interruption and hangup', async () => {
  localStorage.setItem('vb-companion:' + localScope, JSON.stringify({ enabled: true, shape: 'droplet' }))
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('matchMedia', (query: string) => query.includes('reduced-motion') ? media : new EventTarget())
  f.hold()
  const { listen, sent, refresh, synth } = voiceWorkspace(true)
  await waitFor(() => expect(last().home).toBeTruthy())
  const actOn = actions()
  await act(async () => {
    actOn({ kind: 'compose', tool: 'call' })
    actOn({ kind: 'compose', tool: 'call' })
    actOn(press)
  })
  expect(listen).toHaveBeenCalledOnce()
  const input = listen.mock.calls[0][1]
  expect(input.live).toBe(true)
  const call = { kind: 'call' as const, id: last().voice!.id }
  expect(last().voice).toMatchObject({ phase: 'listening', mode: 'live' })
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => {
    actOn({ ...call, id: 'old', op: 'end' })
    input.update('周末去看展', '', true)
    input.level?.(.39)
  })
  await waitFor(() => expect(f.controls).toHaveLength(1))
  expect(sent).toMatchObject([{ text: '周末去看展', voiceCall: true }])
  await act(async () => {
    f.controls[0].partial('**周六**上午有一场[花展](https://example.test/private)。')
    refresh()
  })
  await waitFor(() => expect(synth.speak).toHaveBeenCalledOnce())
  const output = vi.mocked(synth.speak).mock.calls[0][0]
  expect(output.text).toBe(voiceFrames[1].reply)
  await act(async () => output.onstart?.(new Event('start') as SpeechSynthesisEvent))
  await waitFor(() => expect(last().voice).toEqual({ ...voiceFrames[1], id: call.id }))
  expect(last().rows).toEqual([])
  await act(async () => input.update('周末去看展', '改'))
  expect(synth.pause).toHaveBeenCalledOnce()
  expect(last().voice?.speaking).toBe(false)
  await act(async () => input.update('周末去看展', ''))
  expect(synth.resume).toHaveBeenCalledOnce()
  await act(async () => actOn({ ...call, op: 'mute' }))
  expect(input.signal.aborted).toBe(true)
  expect(last().voice).toMatchObject({ id: call.id, phase: 'muted', playing: true })
  await act(async () => {
    input.update('过期音频', '', true)
    actOn({ ...call, op: 'unmute' })
    actOn({ ...call, op: 'unmute' })
  })
  expect(listen).toHaveBeenCalledTimes(2)
  await act(async () => actOn({ ...call, op: 'stop' }))
  expect(synth.cancel).toHaveBeenCalledOnce()
  expect(last().voice).toMatchObject({ playing: false, speaking: false })
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => actOn({ ...call, op: 'end' }))
  expect(listen.mock.calls[1][1].signal.aborted).toBe(true)
  expect(last().voice).toBeUndefined()
  expect(sent).toHaveLength(1)
})

test('native narration has per-reply controls, filters Markdown and reads newly matched replies only once', async () => {
  const mine = post('自己的文字')
  const old = f.chat.post(id, { id: 'agent:alice', kind: 'agent', name: 'Vivian' },
    '**周六**去[看展](https://example.test/private)![隐藏图片](https://example.test/file)。', 'history')
  const { synth, sent } = voiceWorkspace()
  // Auto-read TTS defaults to OFF until the user explicitly enables it.
  await waitFor(() => expect(last().automatic).toBe(false))
  expect(last().rows[0].narration).toBeUndefined()
  expect(last().rows[1].narration).toBe('idle')
  expect(synth.speak).not.toHaveBeenCalled()
  const actOn = actions()
  const read = { kind: 'narrate' as const, id: old.id }
  await act(async () => {
    actOn({ ...read, op: 'start', id: mine.id })
    actOn({ ...read, op: 'start', id: 'missing' })
    actOn({ ...read, op: 'start' })
  })
  await waitFor(() => expect(synth.speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '周六去看展。' })))
  expect(last().rows).toMatchObject([{ id: old.id, narration: 'playing' }])
  await act(async () => actOn({ ...read, op: 'pause' }))
  expect(synth.pause).toHaveBeenCalledOnce()
  expect(last().rows).toMatchObject([{ id: old.id, narration: 'paused' }])
  await act(async () => actOn({ ...read, op: 'resume' }))
  expect(synth.resume).toHaveBeenCalledOnce()
  await act(async () => actOn({ ...read, op: 'stop' }))
  expect(synth.cancel).toHaveBeenCalledOnce()
  expect(last().rows).toMatchObject([{ id: old.id, narration: 'idle' }])
  await act(async () => actOn({ kind: 'automatic', enabled: true }))
  expect(last().automatic).toBe(true)
  await act(async () => actOn({ kind: 'send', text: '新问题' }))
  await waitFor(() => expect(synth.speak).toHaveBeenCalledTimes(2))
  expect(vi.mocked(synth.speak).mock.calls[1][0].text).toBe('回复 新问题')
  expect(synth.osSpeak).not.toHaveBeenCalled()
  await act(async () => actOn({ kind: 'automatic', enabled: false }))
  expect(last().automatic).toBe(false)
  expect(synth.cancel).toHaveBeenCalledTimes(2)
  expect(JSON.parse(localStorage.getItem('vb-voice:' + localScope)!)).toMatchObject({ automatic: false, speaker: 'katy' })
  await act(async () => actOn({ kind: 'send', text: '静默' }))
  await waitFor(() => expect(sent).toHaveLength(2))
  await act(async () => actOn({ kind: 'automatic', enabled: true }))
  await act(async () => actOn({ kind: 'full' }))
  await screen.findByText('回复 静默')
  expect(synth.speak).toHaveBeenCalledTimes(2)
})

test('native topic voice releases capture and pending speech on background, then yields to approval', async () => {
  const { listen, sent, approvals, follow } = voiceWorkspace(true)
  await waitFor(() => expect(last().home).toBeTruthy())
  await act(async () => actions()({ kind: 'garden', op: 'newTopic' }))
  await waitFor(() => expect(last().roomKind).toBe('topic'))
  const actOn = actions()
  await act(async () => actOn({ kind: 'compose', tool: 'call' }))
  const first = listen.mock.calls[0][1]
  await act(async () => first.update('取消本轮', '', true))
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  expect(first.signal.aborted).toBe(true)
  expect(last().voice).toBeUndefined()
  hidden.mockRestore()
  fireEvent(document, new Event('visibilitychange'))
  await act(async () => actOn(press))
  const input = listen.mock.calls[1][1]
  approvals.mockReturnValue([{ kind: 'memory', id: 'pending', text: '请确认', state: 'pending', expires: Date.now() + 60000 }])
  await act(async () => follow.mock.calls[0][3](new Set(['personal'])))
  await screen.findByRole('button', { name: '确认保存' })
  expect(input.signal.aborted).toBe(true)
  await act(async () => {
    actOn({ kind: 'dictate', op: 'send', id: press.id })
    input.finish('旧录音')
  })
  expect(sent).toHaveLength(0)
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '')
})

test('an explicit call opens and ends one real conversation, ignoring replays from the old page', async () => {
  setLocale('en')
  const listen = voiceDevice()
  const { sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const old = actions()
  expect(last()).not.toHaveProperty('automatic')
  await act(async () => old(press))
  expect(listen).not.toHaveBeenCalled()
  await act(async () => {
    old({ kind: 'compose', tool: 'call' })
    old({ kind: 'compose', tool: 'call' })
  })
  await screen.findByRole('dialog', { name: 'Vivian · Voice conversation' })
  expect(listen).toHaveBeenCalledExactlyOnceWith('en-US', expect.objectContaining({ live: true }))
  expect(screen.queryByRole('button', { name: 'Open native chat' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'End conversation' }))
  expect(listen.mock.calls[0][1].signal.aborted).toBe(true)
  await userEvent.click(await screen.findByRole('button', { name: 'Open native chat' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  await act(async () => old({ kind: 'compose', tool: 'call' }))
  expect(listen).toHaveBeenCalledOnce()
  expect(sent).toHaveLength(0)
})

test('microphone denial keeps the full editor usable and never submits a turn', async () => {
  setLocale('en')
  const listen = voiceDevice().mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
  const { sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => actions()({ kind: 'compose', tool: 'call' }))
  await screen.findByText(/Check microphone permissions/)
  expect(listen).toHaveBeenCalledOnce()
  expect(listen.mock.calls[0][1].signal.aborted).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByLabelText('Message')).toHaveProperty('readOnly', false)
  expect(sent).toHaveLength(0)
})

test('compose destination reuses the existing picker and applies the choice to the next native send', async () => {
  f.app.get('/api/devices', c => c.json([{ id: 'desktop', platform: 'desktop', name: '家里电脑', online: true }]))
  const { requests, sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => {
    chat({ kind: 'edit', text: '给我资料' })
    chat({ kind: 'compose', tool: 'destination' })
  })
  await screen.findByRole('dialog', { name: '执行位置' })
  await userEvent.click(await screen.findByRole('radio', { name: /家里电脑/ }))
  await userEvent.click(screen.getByRole('button', { name: '应用到后续消息' }))
  expect(requests.filter(path => path === '/api/devices')).toHaveLength(1)
  await userEvent.click(await screen.findByRole('button', { name: '打开原生对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(last()).toMatchObject({ draft: { text: '给我资料' }, target: '家里电脑' })
  await act(async () => actions()({ kind: 'send', text: '给我资料' }))
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0].execution).toEqual({ deviceId: 'desktop', allowHandoff: false })
})

test('personal composer actions cannot launch in a group or trigger the microphone', async () => {
  await joinGroup()
  const { requests, listen } = voiceWorkspace()
  const chat = await openFromMessages(/看展群/)
  expect(last()).not.toHaveProperty('automatic')
  await act(async () => {
    for (const tool of ['voice', 'call', 'destination'] as const) chat({ kind: 'compose', tool })
    chat(press)
    chat({ kind: 'automatic', enabled: false })
  })
  expect(last().ack).toBe(5)
  expect(localStorage.getItem('vb-voice:' + localScope)).toBeNull()
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  await act(async () => chat({ kind: 'compose', tool: 'add' }))
  await screen.findByRole('menuitem', { name: '添加附件' })
  expect(screen.queryByRole('menuitem', { name: '专属顾问' })).toBeNull()
  expect(screen.queryByRole('menuitem', { name: '创建应用' })).toBeNull()
  expect(listen).not.toHaveBeenCalled()
  expect(requests).not.toContain('/api/devices')
})

test('a running reply cannot start a call and remains stoppable after the add menu closes', async () => {
  f.hold()
  f.chat.send(f.alice, id, { text: '处理中', clientMessageId: 'working' })
  const listen = vi.spyOn(transcription, 'listen')
  const { requests } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => chat({ kind: 'compose', tool: 'call' }))
  expect(plugin.dismiss).not.toHaveBeenCalled()
  expect(listen).not.toHaveBeenCalled()
  await act(async () => chat({ kind: 'compose', tool: 'add' }))
  await screen.findByRole('menuitem', { name: '添加附件' })
  await userEvent.keyboard('{Escape}')
  expect(await screen.findByRole('button', { name: '停止生成' })).toBeTruthy()
  expect(requests.some(path => path.endsWith('/stop'))).toBe(false)
  expect(f.controls[0].signal.aborted).toBe(false)
})

test('a pending send blocks handoff and the retry error survives opening the full composer', async () => {
  const { sent, receipt } = workspace()
  let reject!: (error: Error) => void
  receipt.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => chat({ kind: 'send', text: '待回执' }))
  await waitFor(() => expect(sent).toHaveLength(1))
  await act(async () => {
    for (const tool of ['voice', 'call', 'destination', 'add'] as const) chat({ kind: 'compose', tool })
  })
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => reject(new Error('offline')))
  await waitFor(() => expect(last().draft.retry).toBe(true))
  await act(async () => chat({ kind: 'compose', tool: 'voice' }))
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => chat({ kind: 'compose', tool: 'add' }))
  await screen.findByRole('menuitem', { name: '添加附件' })
  await userEvent.keyboard('{Escape}')
  expect(await screen.findByRole('button', { name: '重试发送' })).toBeTruthy()
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '待回执')
  expect(screen.getByRole('alert').textContent).toContain('发送失败')
  expect(sent).toHaveLength(1)
})

const appSurfaces = [
  { platform: 'android', surface: 'chat' }, { platform: 'android', surface: 'garden' },
  { platform: 'ios', surface: 'chat' }, { platform: 'ios', surface: 'garden' },
] as const

async function enableNativeApps(platform: 'android' | 'ios') {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue(platform)
  plugin.capabilities.mockResolvedValue({ garden: 1, checklist: 1 })
  const { runEngine } = await import('../../packages/light-apps/widgets/engine.worker')
  vi.spyOn(sandbox, 'runWidget').mockImplementation((html, state, event) => runEngine(prepareWidget(html, state, event)))
}

test.each(appSurfaces)('$platform $surface delivers one local app in the original chat', async ({ platform, surface }) => {
  await enableNativeApps(platform)
  const { sent, requests } = workspace(surface === 'garden', false, 'test', false, true)
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(!!last().home).toBe(surface === 'garden')
  const native = actions()
  await act(async () => {
    native({ kind: 'send', text: '做个旅行记账本' })
    native({ kind: 'send', text: '迟到' })
  })
  await screen.findByLabelText('金额', {}, { timeout: 4000 })
  expect(screen.getByLabelText('输入消息')).toBeTruthy()
  expect(sent.map(item => item.text)).toEqual(['做个旅行记账本'])
  expect(await f.messages(id)).toMatchObject([{ text: '做个旅行记账本', localApp: true }])
  expect(f.calls).toHaveLength(0)
  expect(requests.filter(path => path.startsWith('/api/light-apps/model'))).toEqual([
    expect.stringMatching(/^\/api\/light-apps\/model\?requestId=.+/),
  ])
  expect(JSON.stringify(plugin.update.mock.calls)).not.toContain('<input')
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})

test.each(['android', 'ios'] as const)('%s garden resumes a legacy inline trial without sending it again', async platform => {
  await enableNativeApps(platform)
  const request = '做个旅行记账本'
  const source = await f.request<Message>(f.alice, 'conversations/' + id + '/messages?localApp=1', {
    text: request, clientMessageId: 'legacy',
  })
  const origin = 'fioly.inline:' + JSON.stringify([localScope, id, source.id, source.version])
  const title = '旧版旅费'
  localStorage.setItem(origin, JSON.stringify({ id: 'trip', kind: 'create' }))
  localStorage.setItem('fioly.widget-topic:' + JSON.stringify([localScope, 'trip']), JSON.stringify({
    id: 'trip', title, origin, version: 0, updatedAt: 30, prompt: '', trial: { amount: '28.50' },
    html: '<title>旧版旅费</title><label>金额<input name="amount"></label>',
    turns: [{ request, at: 20, steps: ['generate', 'check'], status: 'ready' }], preview: { title, request, tested: 1 },
  }))
  const { sent, requests } = workspace(true, false, 'test', false, true)
  await waitFor(() => expect(last().home).toBeDefined())
  const garden = actions()
  await act(async () => garden({ kind: 'garden', op: 'continue' }))
  const amount = await screen.findByDisplayValue('28.50', {}, { timeout: 4000 })
  await act(async () => garden({ kind: 'send', text: request }))
  fireEvent.input(amount, { target: { value: '36.75' } })
  const save = await screen.findByRole('button', { name: '保存到应用' })
  await waitFor(() => expect(save).toHaveProperty('disabled', false))
  fireEvent.click(save)
  await screen.findByText(/已保存到应用 ·/)
  expect(await listWidgets(localScope)).toMatchObject([{ id: 'trip', origin, state: { amount: '36.75' } }])
  expect(sent).toHaveLength(0)
  expect(requests.some(path => path.includes('light-apps/model'))).toBe(false)
  expect(JSON.stringify([plugin.present.mock.calls, plugin.update.mock.calls])).not.toMatch(/旧版旅费|28\.50|36\.75|<input/)
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})

test.each(appSurfaces)('$platform $surface hands /app to the app builder exactly once', async ({ platform, surface }) => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue(platform)
  const { requests, sent } = surface === 'garden' ? nativeGarden() : workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => {
    chat({ kind: 'send', text: '/app 旅行计算器' })
    chat({ kind: 'send', text: '迟到' })
  })
  await screen.findByRole('heading', { name: '创建应用' }, { timeout: 4000 })
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '旅行计算器')
  expect(sent).toHaveLength(0)
  expect(requests.some(path => path.includes('light-apps/model'))).toBe(false)
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})

test('only the exact /context command is retained and explained when advanced controls are off', async () => {
  const { sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const chat = actions()
  await act(async () => chat({ kind: 'send', text: '/context' }))
  expect(last()).toMatchObject({ error: expect.stringContaining('高级控制'), draft: { text: '/context' } })
  expect(sent).toHaveLength(0)
  await act(async () => setLocale('en'))
  expect(last().error).toContain('advanced controls')
  await act(async () => chat({ kind: 'send', text: '/context notes' }))
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0].text).toBe('/context notes')
  expect(last().error).toBeUndefined()
})

test.each(['chat', 'garden'])('an app question from %s shows help and opens the builder without model generation', async surface => {
  const { sent, requests } = surface === 'garden' ? nativeGarden() : workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => actions()({ kind: 'send', text: '如何制作轻应用？' }))
  await userEvent.click(await screen.findByRole('button', { name: '创建应用' }))
  await screen.findByRole('heading', { name: '创建应用' }, { timeout: 4000 })
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  expect(sent.map(draft => draft.text)).toEqual(['如何制作轻应用？'])
  expect(requests.some(path => path.includes('light-apps/model'))).toBe(false)
})

test('app builder help stays reachable from the full assistant conversation', async () => {
  post('如何制作轻应用')
  workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => actions()({ kind: 'full' }))
  expect(await screen.findByRole('button', { name: '创建应用' })).toBeTruthy()
  expect(agent.snapshot().some(item => item.label === '创建应用')).toBe(true)
})

test('garden → native → full → native → garden shares the draft and detaches old pages', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('android')
  post('已有对话')
  const { requests, sent, unmount } = workspace(true)
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const resume = await screen.findByRole('button', { name: '继续主对话' }, { timeout: 4000 })
  expect(plugin.present).not.toHaveBeenCalled()
  await user.type(screen.getByLabelText('输入消息'), '周六')
  await user.click(resume)
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(plugin.addListener.mock.calls[0][0]).toBe('action')
  const first = plugin.present.mock.calls[0][0]
  expect(first).toMatchObject({ protocol: 1, ack: 0, revision: 1, garden: true, target: '服务器', draft: { text: '周六' } })
  expect(screen.queryByLabelText('输入消息')).toBeNull()
  const old = actions()
  await act(async () => {
    old({ kind: 'edit', text: '周六看展' })
    old({ kind: 'full' })
  })
  expect(plugin.dismiss).toHaveBeenCalledWith({ pageId: first.pageId })
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '周六看展')
  expect(agent.snapshot().some(control => control.label === '打开原生对话')).toBe(true)
  const reopen = screen.getByRole('button', { name: '打开原生对话' })
  reopen.focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(plugin.present.mock.calls[1][0].pageId).not.toBe(first.pageId)
  expect(plugin.present.mock.calls[1][0].ack).toBe(0)
  const current = actions()
  await act(async () => {
    old({ kind: 'send', text: '过期' })
    current({ kind: 'edit', text: '周日下午' })
    current({ kind: 'back' })
  })
  await screen.findByRole('button', { name: '继续主对话' })
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '周日下午')
  expect(requests.filter(path => path.includes('/messages'))).toHaveLength(1)
  expect(sent).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '继续主对话' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(3))
  unmount()
  expect(plugin.dismiss).toHaveBeenCalledTimes(3)
})

test('native read, paging, stream, stop, regenerate and notification use one workspace', async () => {
  for (let n = 1; n <= 51; n++) post(String(n))
  f.hold()
  f.chat.send(f.alice, id, { text: '提问', clientMessageId: 'question' })
  const { requests, refresh, notification } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const first = plugin.present.mock.calls[0][0]
  expect(first.rows).toHaveLength(50)
  expect(first.earlier).toBe(true)
  const answer = first.rows.at(-1)!
  expect(answer.canStop).toBe(true)
  expect(requests.some(path => path.endsWith('/read'))).toBe(false)
  const actOn = actions()
  await act(async () => {
    actOn({ kind: 'read', seq: 9999 })
    actOn({ kind: 'read', seq: answer.seq })
    actOn({ kind: 'read', seq: answer.seq })
    actOn({ kind: 'earlier' })
  })
  await waitFor(() => expect(last()).toMatchObject({ ack: 4, earlier: false }))
  expect(requests.filter(path => path.endsWith('/read'))).toHaveLength(1)
  expect(requests.filter(path => path.includes('?before='))).toHaveLength(1)
  await act(async () => { f.controls[0].partial('回答中'); refresh() })
  await waitFor(() => expect(last().rows).toMatchObject([{ id: answer.id, text: '回答中' }]))
  await act(async () => {
    actOn({ kind: 'stop', id: answer.id })
    actOn({ kind: 'stop', id: answer.id })
  })
  await waitFor(() => expect(plugin.update.mock.calls.some(([change]) => change.rows.some(row => row.status === 'stopped' && row.canRegenerate))).toBe(true))
  await act(async () => { actOn({ kind: 'regenerate', id: answer.id }) })
  expect(requests.filter(path => path.endsWith('/stop'))).toHaveLength(1)
  expect(requests.filter(path => path.endsWith('/retry'))).toHaveLength(1)
  await act(async () => notification.mock.calls[0][0](id))
  await screen.findByLabelText('输入消息')
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  expect(plugin.present).toHaveBeenCalledOnce()
})

test('lost receipt can be retried with the same ID, newer edits survive a slow send', async () => {
  const original = post('引用')
  const { sent, receipt } = workspace()
  receipt.mockRejectedValueOnce(new Error('offline'))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const actOn = actions()
  await act(async () => {
    actOn({ kind: 'reply', id: original.id })
    actOn({ kind: 'send', text: '确认文字' })
    actOn({ kind: 'send', text: '确认文字' })
  })
  await waitFor(() => expect(last().draft.retry).toBe(true))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ replyTo: original.id, text: '确认文字' })
  let accept!: () => void
  receipt.mockImplementationOnce(() => new Promise(resolve => { accept = resolve }))
  await act(async () => { actOn({ kind: 'retry' }) })
  await waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[0]).toEqual(sent[1])
  await act(async () => { actOn({ kind: 'edit', text: '下一条' }) })
  expect(last()).toMatchObject({ ack: 5, draft: { pending: true, text: '下一条' } })
  await act(async () => accept())
  await waitFor(() => expect(last().draft).toMatchObject({ pending: false, text: '下一条' }))
  expect(f.calls).toHaveLength(1)
  await act(async () => { actOn({ kind: 'send', text: '确认文字' }) })
  await waitFor(() => expect(sent).toHaveLength(3))
  expect(sent[2].clientMessageId).not.toBe(sent[0].clientMessageId)
})

test('permission loss dismisses native content and ignores late input', async () => {
  post('私人消息')
  const { blocked, refresh, sent } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const old = actions()
  blocked.mockReturnValue(true)
  await act(async () => refresh())
  await waitFor(() => expect(plugin.dismiss).toHaveBeenCalledOnce())
  expect(screen.queryByText('私人消息')).toBeNull()
  await act(async () => { old({ kind: 'send', text: '旧账号' }) })
  expect(sent).toHaveLength(0)
})

test('new topics follow the current appearance and yield to an approval', async () => {
  const { approvals, follow } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => { actions()({ kind: 'full' }) })
  await userEvent.click(screen.getByRole('button', { name: '创建独立话题' }))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(screen.queryByLabelText('输入消息')).toBeNull()
  await act(async () => {
    setLocale('en')
    document.documentElement.dataset.theme = 'dark'
  })
  await waitFor(() => expect(last()).toMatchObject({ roomKind: 'topic', dark: true, garden: false, locale: 'en', target: 'Server' }))
  expect(last().tabs?.map(tab => tab.label)).toEqual(['Assistant', 'Messages', 'Apps', 'Profile'])
  approvals.mockReturnValue([{ kind: 'memory', id: 'private', text: '请确认', state: 'pending', expires: Date.now() + 60000 }])
  await act(async () => follow.mock.calls[0][3](new Set(['personal'])))
  await screen.findByRole('button', { name: 'Approve and save' })
  expect(plugin.dismiss).toHaveBeenCalledTimes(2)
  approvals.mockReturnValue([])
  await act(async () => follow.mock.calls[0][3](new Set(['personal'])))
  expect(plugin.present).toHaveBeenCalledTimes(2)
})

test('a device approval dismisses the page and cancels pending dictation without releasing the running lease', async () => {
  const identity = JSON.stringify(['http://localhost', 'demo', 'alice'])
  localStorage.setItem('vb-device:' + identity, 'on')
  const close = vi.fn()
  const host = vi.spyOn(deviceHost, 'createDeviceHost').mockReturnValue({ close, wake: vi.fn() })
  const { requests, listen, sent } = voiceWorkspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const old = actions()
  expect(last().target).toBe('本机')
  await act(async () => old(press))
  await act(async () => old({ kind: 'dictate', op: 'send', id: press.id }))
  expect(last().voice?.phase).toBe('finishing')
  const job = { deviceId: 'phone', runId: 'r', roomId: id, lease: 'secret', tools: [], prompt: '查资料', allowHandoff: false }
  const approval = { job, call: { name: 'device_notes', id: 'notes', args: {} }, resolve: vi.fn() }
  await act(async () => host.mock.calls[0][0].change({ status: 'waiting', approval, job }))
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  await screen.findByRole('dialog')
  const input = listen.mock.calls[0][1]
  expect(input.signal.aborted).toBe(true)
  await act(async () => input.finish('过期的听写结果'))
  expect(sent).toHaveLength(0)
  await act(async () => old({ kind: 'compose', tool: 'destination' }))
  expect(requests).not.toContain('/api/devices')
  expect(approval.resolve).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  expect(JSON.stringify(plugin.update.mock.calls)).not.toContain(job.lease)
})

test('offline refreshes coalesce and a new session rejects the previous page', async () => {
  const first = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const old = actions()
  await act(async () => {
    window.dispatchEvent(new Event('offline'))
    post('离线期间')
    old({ kind: 'refresh' })
    old({ kind: 'refresh' })
  })
  expect(first.requests.filter(path => path.includes('/messages'))).toHaveLength(1)
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await waitFor(() => expect(last().rows).toMatchObject([{ text: '离线期间' }]))
  expect(first.requests.filter(path => path.includes('/messages'))).toHaveLength(2)
  await act(async () => { old({ kind: 'edit', text: '旧草稿' }) })
  first.switchAccount()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledTimes(2))
  expect(plugin.dismiss).toHaveBeenCalledOnce()
  expect(plugin.present.mock.calls[1][0]).toMatchObject({ ack: 0, rows: [], draft: { text: '' } })
  await act(async () => { old({ kind: 'send', text: '上一页' }) })
  expect(first.sent).toHaveLength(0)
})

test('the native history receives attachment metadata and can open the full conversation for preview', async () => {
  const { refresh } = workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  await act(async () => {
    f.chat.send(f.alice, id, { text: '查看文件', clientMessageId: 'file',
      attachments: [{ id: 'owned', name: 'gallery.txt', size: 10, mime: 'text/plain' }] })
    refresh()
  })
  await waitFor(() => expect(plugin.update.mock.calls.some(([frame]) =>
    frame.rows.some(row => row.attachments?.[0]?.name === 'gallery.txt'))).toBe(true))
  expect(plugin.dismiss).not.toHaveBeenCalled()
  await act(async () => actions()({ kind: 'full' }))
  await screen.findByLabelText('输入消息')
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})

test('normal entry migrates once, saves before posting and looks up an interrupted send without reposting', async () => {
  sessionHost.enabled = true
  const key = draftKey('http://localhost', 'demo', f.alice.id, id)
  localStorage.setItem(key, JSON.stringify({ text: '旧版草稿' }))
  const { sent, requests, receipt } = workspace(false, true)
  receipt.mockRejectedValueOnce(new Error('lost response'))
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(last().draft.text).toBe('旧版草稿')
  expect(sessionHost.openDraft).toHaveBeenCalledExactlyOnceWith({
    server: 'http://localhost', serverId: 'demo', userId: 'alice', roomId: id,
  })
  await waitFor(() => expect(sessionHost.saveDraft).toHaveBeenCalledOnce())
  expect(sessionHost.saveDraft.mock.calls[0][0]).toMatchObject({ revision: 0, generation: 'login' })
  expect(JSON.parse(sessionHost.saveDraft.mock.calls[0][0].value!).text).toBe('旧版草稿')
  const submit = actions()
  let release!: () => void
  sessionHost.saveDraft.mockImplementationOnce(({ revision }) => new Promise(resolve => {
    release = () => resolve({ revision: revision + 1 })
  }))
  await act(async () => { submit({ kind: 'send', text: '旧版草稿' }) })
  expect(sent).toHaveLength(0)
  await waitFor(() => expect(sessionHost.saveDraft).toHaveBeenCalledTimes(2))
  const queued = JSON.parse(sessionHost.saveDraft.mock.calls[1][0].value!)
  expect(queued.clientMessageId).toBeTruthy()
  await act(async () => release())
  await waitFor(() => expect(last().draft).toEqual({ text: '', pending: false, retry: false }))
  expect(sent).toEqual([queued])
  expect(requests.filter(path => path.endsWith('/message-receipt'))).toHaveLength(1)
  expect(sessionHost.saveDraft.mock.calls.at(-1)![0]).toMatchObject({ revision: 2, value: null })
  expect(localStorage.getItem(key)).toBeNull()
  expect(f.calls).toHaveLength(1)
})

test('the first displayed frame uses the native revision and the full editor shares the same writer', async () => {
  sessionHost.enabled = true
  const key = draftKey('http://localhost', 'demo', f.alice.id, id)
  localStorage.setItem(key, JSON.stringify({ text: '过期' }))
  sessionHost.openDraft.mockResolvedValueOnce({ revision: 9, generation: 'active', value: JSON.stringify({ text: '新版' }) })
  workspace()
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(plugin.present.mock.calls[0][0].draft.text).toBe('新版')
  await act(async () => { actions()({ kind: 'full' }) })
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '新版')
  await userEvent.type(screen.getByLabelText('输入消息'), '好')
  expect(sessionHost.openDraft).toHaveBeenCalledOnce()
  await waitFor(() => expect(sessionHost.saveDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    revision: 9, generation: 'active', value: localStorage.getItem(key),
  })))
  expect(JSON.parse(localStorage.getItem(key)!).text).toBe('新版好')
})

test('a bearerless session stays on local draft storage', async () => {
  sessionHost.enabled = true
  workspace(false, true, '')
  await waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  expect(sessionHost.openDraft).not.toHaveBeenCalled()
})

test('a build without the switch keeps the existing editor', async () => {
  sessionHost.enabled = true
  vi.stubEnv('VITE_NATIVE_CHAT', '0')
  workspace()
  await screen.findByLabelText('输入消息')
  expect(plugin.addListener).not.toHaveBeenCalled()
  expect(sessionHost.openDraft).not.toHaveBeenCalled()
})

test('failed presentation releases the Web editor and requires explicit re-entry', async () => {
  plugin.present.mockRejectedValueOnce(new Error('unavailable'))
  const { refresh } = workspace()
  await screen.findByLabelText('输入消息')
  await act(async () => refresh())
  expect(plugin.present).toHaveBeenCalledOnce()
  expect(plugin.dismiss).toHaveBeenCalledOnce()
})
