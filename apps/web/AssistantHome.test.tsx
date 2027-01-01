// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { useGardenScene } from './Garden'
import { readScene, sceneForWeather } from './gardenScenes'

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
  vi.useRealTimers()
  delete document.documentElement.dataset.theme
})

function setup(startInGarden = false) {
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
  function Scene({ room, jump }: { room: Conversation; jump: boolean }) {
    const [landing, showGarden] = useState(startInGarden)
    const garden = useGardenScene(alice.id)
    return <CompanionProvider storageKey="profile-pet">
      <Chat view={view} server="local" instanceId="one" room={room} client={client} openGroup={vi.fn()}
        assistant={{ header, rooms: [main, direct], revision: view.revision, connection: 'online', connectionLabel: '已连接',
          garden: landing && garden ? { ...garden, continueChat: () => showGarden(false) } : undefined }}
        source={jump ? source : undefined} onLocated={opened} />
    </CompanionProvider>
  }
  const result = render(<Scene room={main} jump={false} />)
  return { user: userEvent.setup(), requests, view, opened, show: (room: Conversation, jump = false) => result.rerender(<Scene room={room} jump={jump} />) }
}

test('the garden opens real follow-ups and preserves the main draft and previous messages', async () => {
  const store = new Store(h.services)
  store.put(alice.id, 'card', { kind: 'memory', id: 'm1', source, state: 'pending', text: '偏好人少的展览',
    version: 1, updated: now, expires: now + 3600000 })
  const { user, requests, view, show } = setup(true)
  const noticeBtn = await screen.findByRole('button', { name: '1 项等你确认' })
  expect(screen.queryByRole('button', { name: '继续主对话' })).toBeNull()
  expect(screen.queryByText(main.preview)).toBeNull()
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeTruthy()
  await user.click(noticeBtn)
  expect(await screen.findByText('偏好人少的展览')).toBeTruthy()
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeNull()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const result = await agent.act({ steps: [{ ref: '周末看展', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  const box = screen.getByRole('textbox', { name: '输入消息' })
  expect((box as HTMLTextAreaElement).value).toContain('周末想和两位朋友')
  expect(requests).not.toContain('/api/files')
  store.put(alice.id, 'card', { kind: 'memory', id: 'm1', source, state: 'rejected', text: '偏好人少的展览',
    version: 2, updated: now, expires: now + 3600000 })
  view.revision++
  show(main)
  const resume = await screen.findByRole('button', { name: '继续主对话' })
  await user.click(resume)
  expect(await screen.findByText(main.preview)).toBeTruthy()
  expect(header.querySelector('.garden-landscape')).toBeNull()
  expect(screen.getByRole('textbox')).toBe(box)
  expect((box as HTMLTextAreaElement).value).toContain('周末想和两位朋友')
})

test('an unread reply opens history directly and stays there after sync', async () => {
  const { show, opened } = setup(true)
  await screen.findByRole('button', { name: '继续主对话' })
  show({ ...main, unread: 1 })
  await screen.findByText(main.preview)
  show(main)
  expect(screen.queryByRole('button', { name: '花园光线' })).toBeNull()
  show(main, true)
  await waitFor(() => expect(opened).toHaveBeenCalledOnce())
  show(direct)
  expect(header.querySelector('.garden-landscape')).toBeNull()
})

test('source navigation bypasses the garden and its buttons stay out of direct chats', async () => {
  const { show, opened } = setup(true)
  await screen.findByRole('button', { name: '继续主对话' })
  show(main, true)
  await waitFor(() => expect(document.activeElement?.id).toBe('vb-message-original'))
  expect(opened).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: '花园光线' })).toBeNull()
  show(direct)
  expect(header.childElementCount).toBe(0)
})

test('classic opens the main history without any garden media', async () => {
  localStorage.setItem('vb-preset', 'classic')
  setup(true)
  expect(await screen.findByText(main.preview)).toBeTruthy()
  expect(header.querySelector('.garden-landscape')).toBeNull()
  expect(document.documentElement.dataset.light).toBeUndefined()
})

test('the selected light follows the user into chat while the flowers stay on the landing page', async () => {
  const { user } = setup(true)
  const resume = await screen.findByRole('button', { name: '继续主对话' })
  await user.click(screen.getByRole('button', { name: '花园光线' }))
  await user.click(await screen.findByText('暮色'))
  expect(document.documentElement.dataset.scene).toBe('dusk')
  await user.click(resume)
  expect(await screen.findByText(main.preview)).toBeTruthy()
  expect(document.documentElement.dataset.light).toBe('dusk')
  expect(document.documentElement.dataset.scene).toBeUndefined()
  expect(header.querySelector('.garden-landscape')).toBeNull()
})

test('layers can be mixed and saved without accessing weather, or matched to a city on demand', async () => {
  const { user } = setup(true)
  await screen.findByRole('button', { name: '继续主对话' })
  const network = vi.fn(async (url: string) => url.includes('geocoding')
    ? Response.json({ results: [{ name: '杭州', longitude: 120.15, latitude: 30.25 }] })
    : Response.json({ current: { weather_code: 73 } }))
  vi.stubGlobal('fetch', network)
  expect((await agent.act({ steps: [{ ref: '花园光线', action: 'press' }, { ref: '装扮花园', action: 'press' }] })).ok).toBe(true)
  const panel = within(await screen.findByRole('dialog', { name: '装扮花园' }))
  await user.click(panel.getByRole('checkbox', { name: '松林' }))
  await user.click(within(panel.getByRole('radiogroup', { name: '左侧花枝' })).getByRole('radio', { name: '雏菊' }))
  await user.click(panel.getByRole('button', { name: '应用' }))
  expect(Array.from(header.querySelectorAll('.garden-horizon'), layer => layer.getAttribute('data-view')))
    .toEqual(['alpine', 'forest'])
  expect(header.querySelector('.garden-cosmos')?.getAttribute('data-flower')).toBe('chamomile')
  expect(network).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '花园光线' }))
  await user.click(await screen.findByRole('button', { name: '装扮花园' }))
  await user.type(screen.getByRole('textbox', { name: '城市' }), '杭州')
  await user.click(screen.getByRole('button', { name: '按天气搭配' }))
  await screen.findByText('杭州 · 雪天')
  await user.click(screen.getByRole('button', { name: '按天气搭配' }))
  expect(network).toHaveBeenCalledTimes(2)
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(header.querySelector('.garden-horizon')?.getAttribute('data-view')).toBe('alpine')
  expect(header.querySelector('.garden-atmosphere')?.getAttribute('data-weather')).toBe('snow')
})

test('weather is independent of the landscape, previews before applying and preserves older scenes', async () => {
  const key = 'vb-garden:' + alice.id
  const previous = { sky: 'cirrus', view: 'lake', left: 'tulips', right: 'none', daily: false, speak: true }
  localStorage.setItem(key, JSON.stringify(previous))
  expect(readScene(key)).toEqual({ ...previous, weather: 'fair' })
  const { user } = setup(true)
  const openStyle = async () => {
    await user.click(await screen.findByRole('button', { name: '花园光线' }))
    await user.click(await screen.findByRole('button', { name: '装扮花园' }))
  }
  await openStyle()
  const weather = screen.getByRole('radiogroup', { name: '天气' })
  await user.click(within(weather).getByRole('radio', { name: '下雨' }))
  expect(document.querySelector('.garden-sample [data-weather="rain"]')).toBeTruthy()
  expect(header.querySelector('.garden-atmosphere')).toBeNull()
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeNull()
  await user.keyboard('{ArrowRight}')
  expect(document.querySelector('.garden-sample [data-weather="snow"]')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(readScene(key).weather).toBe('fair')
  await openStyle()
  await user.click(screen.getByRole('radio', { name: '下雨' }))
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(readScene(key)).toEqual({ ...previous, weather: 'rain' })
  expect(header.querySelector('.garden-landscape[data-moving] [data-weather="rain"]')).toBeTruthy()
  fireEvent.blur(window)
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeNull()
  fireEvent.focus(window)
  await openStyle()
  await user.click(screen.getByRole('radio', { name: '晴好' }))
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(header.querySelector('.garden-atmosphere')).toBeNull()
})

test('city weather distinguishes fog, drizzle, rain, snow showers and thunderstorms', () => {
  for (const code of [0, 1, 2, 3]) expect(sceneForWeather(code).layers.weather).toBe('fair')
  for (const code of [45, 48]) expect(sceneForWeather(code).layers.weather).toBe('mist')
  for (const code of [51, 61, 66, 80, 82, 95, 99]) expect(sceneForWeather(code).layers.weather).toBe('rain')
  for (const code of [71, 73, 75, 77, 85, 86]) expect(sceneForWeather(code).layers.weather).toBe('snow')
})

test('the garden cycles the light on the same flowers and pauses when the client is hidden', async () => {
  const { user } = setup(true)
  await screen.findByRole('button', { name: '继续主对话' })
  await user.click(screen.getByRole('button', { name: '花园光线' }))
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  fireEvent.click(screen.getByText('循环播放'))
  const phase = () => header.querySelector<HTMLElement>('.garden-landscape')?.dataset.light
  const flower = header.querySelector('.garden-cosmos')
  expect(flower).toBeTruthy()
  expect(phase()).toBe('morning')
  act(() => { vi.advanceTimersByTime(5400) })
  expect(phase()).toBe('golden')
  expect(header.querySelector('.garden-cosmos')).toBe(flower)
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    fireEvent(document, new Event('visibilitychange'))
    act(() => { vi.advanceTimersByTime(10800) })
    expect(phase()).toBe('golden')
    expect(header.querySelector('.garden-landscape[data-moving]')).toBeNull()
  } finally {
    visible.mockRestore()
  }
  fireEvent(document, new Event('visibilitychange'))
  act(() => { vi.advanceTimersByTime(5400) })
  expect(phase()).toBe('dusk')
  fireEvent.blur(window)
  act(() => { vi.advanceTimersByTime(10_800) })
  expect(phase()).toBe('dusk')
  fireEvent.focus(window)
  act(() => { vi.advanceTimersByTime(5400) })
  expect(phase()).toBe('night')
  fireEvent.click(screen.getByRole('button', { name: '继续主对话' }))
  act(() => { vi.advanceTimersByTime(5400) })
  expect(document.documentElement.dataset.scene).toBeUndefined()
  expect(document.documentElement.dataset.light).toBe('night')
})

test('inactivity freezes the selected scene until a user interaction and blur blocks pointer wake', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] })
  setup(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  const layer = header.querySelector<HTMLElement>('.garden-landscape')!
  const moving = () => layer.hasAttribute('data-moving')
  expect(moving()).toBe(true)
  act(() => { vi.advanceTimersByTime(19_500) })
  fireEvent.pointerMove(window, { clientX: 100, clientY: 120 })
  act(() => { vi.advanceTimersByTime(19_999) })
  expect(moving()).toBe(true)
  act(() => { vi.advanceTimersByTime(1) })
  expect(moving()).toBe(false)
  fireEvent.keyDown(window, { key: 'Tab' })
  expect(moving()).toBe(true)
  fireEvent.blur(window)
  fireEvent.pointerMove(window)
  expect(moving()).toBe(false)
  fireEvent.focus(window)
  expect(moving()).toBe(true)
  act(() => { vi.advanceTimersByTime(20_000) })
  expect(moving()).toBe(false)
  const pet = screen.getByRole('button', { name: '摸摸绒糖' })
  fireEvent.pointerDown(pet, { pointerType: 'touch' })
  fireEvent.click(pet)
  expect(moving()).toBe(true)
  expect(pet.hasAttribute('data-greeting')).toBe(true)
  act(() => { vi.advanceTimersByTime(1200) })
  expect(pet.hasAttribute('data-greeting')).toBe(false)
})

test('scene changes respect the local clock, the theme and reduced motion without decoding a film', async () => {
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', (query: string) => query.includes('reduced-motion') ? motion : new EventTarget())
  const { user } = setup(true)
  await screen.findByRole('button', { name: '继续主对话' })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 29, 16, 55))
  fireEvent(window, new Event('pageshow'))
  const scene = () => header.querySelector<HTMLElement>('.garden-landscape')!.dataset.light
  expect(scene()).toBe('golden')
  expect(document.querySelector('video, canvas')).toBeNull()
  expect(header.querySelector('.garden-flax')).toBeTruthy()
  vi.setSystemTime(new Date(2026, 11, 29, 18, 0))
  fireEvent(document, new Event('visibilitychange'))
  expect(scene()).toBe('dusk')
  await act(async () => { document.documentElement.dataset.theme = 'dark' })
  expect(scene()).toBe('night')
  motion.matches = true
  act(() => { motion.dispatchEvent(new Event('change')) })
  await user.click(screen.getByRole('button', { name: '花园光线' }))
  expect(screen.queryByText('循环播放')).toBeNull()
  await user.click(await screen.findByText('清晨'))
  expect(scene()).toBe('morning')
  fireEvent.pointerDown(window)
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeNull()
  expect(screen.getByRole('heading').textContent).toContain('早上好')
  motion.matches = false
  act(() => { motion.dispatchEvent(new Event('change')) })
  expect(header.querySelector('.garden-landscape[data-moving]')).toBeTruthy()
})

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
  const home = await agent.act({ steps: [{ ref: '打开Fio的助手主页', action: 'press' }] })
  expect(home.ok, home.error?.message).toBe(true)
  const panel = within(await screen.findByRole('dialog', { name: 'Fio' }))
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
  const title = screen.getByRole('button', { name: /Open Fio/ })
  await user.click(title)
  const active = await screen.findByRole('tab', { name: 'Activity' })
  expect(active.getAttribute('aria-selected')).toBe('true')
  await user.click(screen.getByRole('button', { name: 'Change assistant appearance' }))
  await user.click(screen.getByRole('radio', { name: 'Iris' }))
  expect(header.querySelector('.assistant-portrait [data-shape="spark"]')).toBeTruthy()
  await user.click(screen.getByRole('tab', { name: 'Tasks' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(title))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(header.querySelector('.assistant-avatar [data-shape="spark"]')).toBeTruthy()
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
