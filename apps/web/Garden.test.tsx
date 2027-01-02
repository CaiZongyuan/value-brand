// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Conversation, ViewProps } from '../../packages/contracts'
import { setLocale } from '../../packages/ui/i18n'
import { Garden, useGardenScene } from './Garden'
import { gardens, readScene, sceneForDay, selectedViews, shuffleScene } from './gardenScenes'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.checkVisibility = () => true
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover]{display:block!important}' }))

const agent = createAgent()
const header = document.createElement('div')
const key = 'vb-garden:alice'
const view: ViewProps = {
  user: { id: 'alice', name: '小雨', email: 'alice@example.test', role: 'user' },
  profile: { nickname: '', assistant: 'Vivian', tone: '', instructions: '', autoMemory: false },
  api: async <T,>() => null as T, community: false, revision: 0,
  toast: vi.fn(), refresh: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
}
const room: Conversation = {
  id: 'main:alice', ownerId: view.user.id, kind: 'main', members: [], title: '', preview: '', updatedAt: 0, unread: 0,
}

function Home() {
  const garden = useGardenScene(view.user.id)!
  return <Garden controls={{ ...garden, continueChat: vi.fn() }} view={view} room={room} header={header}
    typing={false} reduced={false} covered={false} openProfile={vi.fn()} />
}

beforeEach(() => {
  document.body.append(header)
  vi.stubGlobal('matchMedia', (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  header.remove()
  localStorage.clear()
  setLocale('zh-CN')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function frame(selector: '.garden-sample' | '.garden-landscape') {
  const root = document.querySelector<HTMLElement>(selector)!
  return {
    light: root.dataset.light,
    clouds: root.querySelector<HTMLImageElement>('.garden-clouds')?.src,
    stars: !!root.querySelector('.garden-stars'),
    views: Array.from(root.querySelectorAll<HTMLElement>('.garden-horizon'), img => img.dataset.view),
    left: root.querySelector<HTMLElement>('.garden-cosmos')?.dataset.flower,
    right: root.querySelector<HTMLElement>('.garden-flax')?.dataset.flower,
    weather: root.querySelector<HTMLElement>('.garden-atmosphere')?.dataset.weather,
  }
}

async function openStyle(user: ReturnType<typeof userEvent.setup>, english = false) {
  await user.click(screen.getByRole('button', { name: english ? 'Garden light' : '花园光线' }))
  await user.click(await screen.findByRole('button', { name: english ? 'Style your garden' : '装扮花园' }))
}

test('all eight landscape combinations use only the selected textures in depth order', async () => {
  const saved = { ...gardens.meadow, weather: 'rain', daily: false, speak: true }
  localStorage.setItem(key, JSON.stringify(saved))
  const user = userEvent.setup()
  render(<Home />)
  await openStyle(user)
  const group = within(screen.getByRole('group', { name: '远景' }))
  expect(group.getAllByRole('checkbox', { checked: false })).toHaveLength(3)
  const steps = [
    ['湖畔', ['lake']], ['松林', ['forest', 'lake']], ['湖畔', ['forest']],
    ['雪山', ['alpine', 'forest']], ['松林', ['alpine']], ['湖畔', ['alpine', 'lake']],
    ['松林', ['alpine', 'forest', 'lake']],
  ] as const
  for (const [name, expected] of steps) {
    const choice = group.getByRole('checkbox', { name })
    choice.focus()
    await user.keyboard('[Space]')
    expect(frame('.garden-sample').views).toEqual(expected)
  }
  expect(header.querySelector('.garden-distance')).toBeNull()
  expect(readScene(key)).toEqual(saved)
  const preview = frame('.garden-sample')
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(frame('.garden-landscape')).toEqual(preview)
  expect(readScene(key)).toEqual({ ...saved, view: ['alpine', 'forest', 'lake'] })

  await openStyle(user)
  for (const choice of screen.getAllByRole('checkbox', { checked: true })) await user.click(choice)
  expect(document.querySelector('.garden-sample .garden-distance')).toBeNull()
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(header.querySelector('.garden-distance')).toBeNull()
  expect(readScene(key)).toEqual(saved)
})

test('the agent can mix landscape options and a mood replaces the whole stack', async () => {
  setLocale('en')
  const user = userEvent.setup()
  render(<Home />)
  await openStyle(user, true)
  const controls = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more' && entry.component !== 'closed')
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  const labels = controls.map(entry => entry.label)
  expect(labels).toEqual(expect.arrayContaining(['Landscape', 'Snow peak', 'Pines', 'Lake', 'New scene each day']))
  const items = controls.find(entry => entry.label === 'Landscape')?.items
  const choices = items?.map(item => item.label)
  expect(choices).toEqual(['Snow peak', 'Pines', 'Lake'])
  const result = await agent.act({ steps: [
    { ref: 'New scene each day', action: 'setChecked', args: [true] },
    { ref: 'Landscape', action: 'setValue', args: [choices!.toReversed()] },
    { ref: 'Weather', action: 'setValue', args: ['Rain'] },
    { ref: 'Sky', action: 'setValue', args: ['Clouds'] },
    { ref: 'Left flowers', action: 'setValue', args: ['Daisy'] },
    { ref: 'Right flowers', action: 'setValue', args: ['Tulip'] },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(frame('.garden-sample')).toMatchObject({
    views: ['alpine', 'forest', 'lake'], weather: 'rain', clouds: expect.any(String), left: 'chamomile', right: 'tulips',
  })
  await user.click(screen.getByRole('button', { name: 'Fresh' }))
  expect(frame('.garden-sample').views).toEqual(['lake'])
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(localStorage.getItem(key)).toBeNull()
  expect(frame('.garden-landscape').views).toEqual(['alpine'])
})

test('a cached city forecast replaces a stack and allows another layer before applying', async () => {
  const saved = { ...gardens.bright, view: ['forest', 'lake'], daily: false, speak: true }
  localStorage.setItem(key, JSON.stringify(saved))
  localStorage.setItem('vb-weather:zh-CN:杭州', JSON.stringify({ city: '杭州', code: 73, until: Date.now() + 60000 }))
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const user = userEvent.setup()
  render(<Home />)
  expect(frame('.garden-landscape').views).toEqual(['forest', 'lake'])
  await openStyle(user)
  await user.type(screen.getByRole('textbox', { name: '城市' }), '杭州')
  await user.click(screen.getByRole('button', { name: '按天气搭配' }))
  await screen.findByText('杭州 · 雪天')
  expect(frame('.garden-sample')).toMatchObject({ views: ['alpine'], weather: 'snow' })
  await user.click(screen.getByText('松林'))
  expect(readScene(key)).toEqual(saved)
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(frame('.garden-landscape')).toMatchObject({ views: ['alpine', 'forest'], weather: 'snow' })
  expect(readScene(key).speak).toBe(true)
  expect(network).not.toHaveBeenCalled()
})

test('daily preview, apply and manual edits use the same local day, including midnight while open', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2027, 0, 6, 12))
  const user = userEvent.setup()
  render(<Home />)
  await openStyle(user)
  const daily = screen.getByRole('switch', { name: '每天换一景' })
  daily.focus()
  await user.keyboard('[Space]')
  const today = frame('.garden-sample')
  expect(today).not.toEqual(frame('.garden-landscape'))
  expect(localStorage.getItem(key)).toBeNull()
  vi.setSystemTime(new Date(2027, 0, 7, 0, 1))
  fireEvent(window, new Event('pageshow'))
  const tomorrow = frame('.garden-sample')
  expect(tomorrow).not.toEqual(today)
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(frame('.garden-landscape')).toEqual(tomorrow)
  expect(readScene(key).daily).toBe(true)
  expect(readScene(key)).toEqual(sceneForDay(readScene(key), new Date()))

  vi.setSystemTime(new Date(2027, 0, 8, 10))
  fireEvent(window, new Event('pageshow'))
  const nextDay = frame('.garden-landscape')
  expect(nextDay).not.toEqual(tomorrow)
  await openStyle(user)
  expect(frame('.garden-sample')).toEqual(nextDay)
  await user.click(screen.getByRole('radio', { name: '下雨' }))
  expect(screen.getByRole('switch', { name: '每天换一景', checked: false })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '应用' }))
  expect(frame('.garden-landscape')).toEqual({ ...nextDay, weather: 'rain' })
  expect(readScene(key).daily).toBe(false)
})

test('older scenes preserve one view or meadow and stored stacks discard duplicates and unknown names', () => {
  for (const preset of Object.values(gardens)) {
    const saved = { ...preset, daily: false, speak: true }
    localStorage.setItem(key, JSON.stringify(saved))
    expect(readScene(key)).toEqual(saved)
  }
  localStorage.setItem(key, JSON.stringify({ ...gardens.calm, view: ['lake', 'forest', 'lake', 'unknown', 'meadow'] }))
  expect(readScene(key).view).toEqual(['forest', 'lake'])
})

test('seeded shuffles cover every subset of mountain, forest and lake', () => {
  const combinations = new Set(Array.from({ length: 128 }, (_, seed) => selectedViews(shuffleScene(seed).view).join()))
  expect(combinations.size).toBe(8)
})

test('desktop frameless CSS resets inherited drag on .garden-landscape and keeps .vb-view clickable', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const css = readFileSync(resolve(import.meta.dirname, 'styles.css'), 'utf8')
  expect(css).toMatch(/\[data-desktop-platform\]\s*:is\(\.garden-landscape,\s*\.vb-chat-aura-wrap\)\s*\{[^}]*-webkit-app-region:\s*initial/s)
  expect(css).toMatch(/\.vb-view[\s\S]*?-webkit-app-region:\s*no-drag/)
  expect(css).toMatch(/\.assistant-panel[\s\S]*?-webkit-app-region:\s*no-drag/)
})
