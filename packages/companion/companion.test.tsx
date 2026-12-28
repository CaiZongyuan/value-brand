// @vitest-environment jsdom
import { useImperativeHandle, useLayoutEffect, type ComponentProps } from 'react'
import type { BloubBotProps } from '@meowsora/bloub-react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../ui/i18n'
import { Companion, CompanionProvider, CompanionSettings } from './index'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.checkVisibility = () => true
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
const agent = createAgent()
const play = vi.fn()
let player: BloubBotProps
vi.mock('@meowsora/bloub-react', () => {
  return {
    BloubBot(props: BloubBotProps) {
      player = props
      useImperativeHandle(props.ref, () => ({ canvas: document.createElement('canvas'), play, replay: vi.fn() }))
      useLayoutEffect(() => props.onRenderStatus?.('ready'), [])
      return <canvas />
    },
  }
})

const motion = Object.assign(new EventTarget(), { matches: false })
const resolution = new EventTarget()
let hidden = false
let intersect: (onScreen: boolean) => void

beforeEach(() => {
  hidden = false
  motion.matches = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.stubGlobal('matchMedia', (query: string) => query.includes('reduced-motion') ? motion : resolution)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('WebGL2RenderingContext', class {})
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = onScreen => act(() => callback([{ isIntersecting: onScreen }]))
    }
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  play.mockClear()
  setLocale('zh-CN')
  delete document.documentElement.dataset.theme
  localStorage.clear()
})

function settings(key = 'one') {
  return <CompanionProvider storageKey={key}><CompanionSettings /></CompanionProvider>
}

function chat(state: ComponentProps<typeof Companion>['state'] = 'idle', size?: number) {
  return <CompanionProvider storageKey="one">
    <Companion state={state} fallback={<span>Brand</span>} size={size} />
  </CompanionProvider>
}

test('the switch and arrow keys remember this account’s pet, with no player in reduced motion', async () => {
  motion.matches = true
  localStorage.setItem('one', '{')
  const user = userEvent.setup()
  const view = render(settings())
  expect(screen.getByRole('switch', { name: '助手宠物' }).getAttribute('aria-checked')).toBe('false')
  await user.tab()
  await user.keyboard(' ')
  intersect(true)
  await user.tab()
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('radio', { name: '云朵' }).getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: '云朵' }))
  view.rerender(settings('two'))
  expect(screen.queryByRole('radiogroup')).toBeNull()
  view.rerender(chat())
  intersect(true)
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeTruthy()
  view.rerender(settings())
  await user.click(screen.getByRole('switch'))
  view.rerender(chat())
  expect(view.container.textContent).toBe('Brand')
  expect(view.container.querySelector('.companion')).toBeNull()
  expect(localStorage.getItem('two')).toBeNull()
})

test('blocked storage still allows a local choice, and changing account resets it', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  const view = render(settings())
  await userEvent.click(screen.getByRole('switch'))
  expect(screen.getByRole('radio', { name: '栗子' }).getAttribute('aria-checked')).toBe('true')
  view.rerender(settings('two'))
  expect(screen.queryByRole('radiogroup')).toBeNull()
})

test('ui-sdk discovers the named settings, chooses an appearance and greets the pet', async () => {
  setLocale('en')
  render(settings())
  const enabled = await agent.act({ steps: [{ ref: 'Assistant pet', action: 'setChecked', args: [true] }] })
  expect(enabled.ok, enabled.error?.message).toBe(true)
  intersect(true)
  await screen.findByRole('button', { name: 'Pet Chestnut' })
  const controls = agent.snapshot().filter(c => !c.offPage && !['more', 'closed'].includes(c.component))
  for (const item of controls) expect(item.label).toBeTruthy()
  expect(controls.map(item => item.label)).toEqual(expect.arrayContaining(['Assistant pet', 'Pet appearance', 'Pet Chestnut']))
  const cloud = controls.find(item => item.label === 'Pet appearance')?.items?.find(item => item.label === 'Cloud')
  expect(cloud).toBeTruthy()
  const result = await agent.act({ steps: [
    { ref: 'Pet appearance', action: 'setValue', args: [cloud!.value] },
    { ref: 'Pet Cloud', action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(player.shape).toBe('cloud')
  expect(play).toHaveBeenCalledWith('hop')
  document.documentElement.dataset.theme = 'dark'
  await waitFor(() => expect(player.theme).toBe('dark'))
  act(() => setLocale('zh-CN'))
  expect(screen.getByRole('button', { name: '摸摸云朵' })).toBeTruthy()
})

test('chat uses one canvas, limits pixels and bursts, and resumes on activity or a tap', async () => {
  localStorage.setItem('one', JSON.stringify({ enabled: true, shape: 'ghost' }))
  vi.stubGlobal('devicePixelRatio', 4)
  let tick: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1 })
  const cancel = vi.fn()
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const view = render(chat('idle', 500))
  intersect(true)
  const pet = await screen.findByRole('button', { name: '摸摸小幽灵' })
  const canvas = view.container.querySelector('canvas')
  expect(player).toMatchObject({ size: 48, state: 'idle', paused: false, material: 'flat' })
  act(() => tick(performance.now() + 2000))
  expect(player.paused).toBe(true)
  fireEvent.click(pet)
  expect(play).toHaveBeenCalledWith('tilt')
  expect(player.paused).toBe(false)
  vi.stubGlobal('devicePixelRatio', 1)
  act(() => { resolution.dispatchEvent(new Event('change')) })
  expect(player.size).toBe(96)
  for (const [activity, expected] of [['listening', 'listen'], ['thinking', 'think'], ['speaking', 'speak']] as const) {
    view.rerender(chat(activity))
    expect(player).toMatchObject({ size: 44, state: expected, paused: false })
    expect(view.container.querySelector('canvas')).toBe(canvas)
    act(() => { for (let i = 0; i < 144; i++) tick(performance.now()) })
    expect(player.paused).toBe(true)
  }
  intersect(false)
  expect(player.paused).toBe(true)
  intersect(true)
  expect(player.paused).toBe(false)
  hidden = true
  fireEvent(document, new Event('visibilitychange'))
  expect(player.paused).toBe(true)
  expect(cancel).toHaveBeenCalled()
  motion.matches = true
  act(() => { motion.dispatchEvent(new Event('change')) })
  expect(view.container.querySelector('canvas')).toBeNull()
})

test.each(['error', 'unavailable'] as const)('context recovery and terminal %s restore the right fallback', async reason => {
  localStorage.setItem('one', JSON.stringify({ enabled: true, shape: 'cloud' }))
  const view = render(chat())
  intersect(true)
  await screen.findByRole('button', { name: '摸摸云朵' })
  act(() => player.onRenderStatus?.('lost'))
  expect(screen.getByText('Brand')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  expect(player.paused).toBe(true)
  act(() => player.onRenderStatus?.('ready'))
  expect(screen.queryByText('Brand')).toBeNull()
  expect(player.paused).toBe(false)
  act(() => player.onRenderStatus?.(reason))
  expect(view.container.textContent).toBe('Brand')
  expect(view.container.querySelector('canvas')).toBeNull()
})
