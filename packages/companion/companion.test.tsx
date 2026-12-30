// @vitest-environment jsdom
import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import type { BloubBotProps } from '@meowsora/bloub-react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../ui/i18n'
import { Companion, CompanionProvider, CompanionSettings, type Activity } from './index'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.checkVisibility = () => true
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
const agent = createAgent()
const play = vi.fn()
let player: BloubBotProps
vi.mock(import('@meowsora/bloub-react'), async original => {
  return {
    ...await original(),
    BloubBot(props: BloubBotProps) {
      player = props
      const paused = useRef(props.paused)
      useEffect(() => { paused.current = props.paused }, [props.paused])
      useImperativeHandle(props.ref, () => ({
        canvas: document.createElement('canvas'),
        play(action) { if (!paused.current) play(action) },
        replay: vi.fn(),
      }))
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

function chat(state: Activity = 'idle', size?: number, reduced?: boolean) {
  return <CompanionProvider storageKey="one">
    <Companion state={state} fallback={<span>Brand</span>} size={size} reduced={reduced} />
  </CompanionProvider>
}

test('a saved off switch keeps the brand even with a missing or unrecognized shape', () => {
  localStorage.setItem('one', JSON.stringify({ enabled: false }))
  const view = render(chat())
  expect(view.container.textContent).toBe('Brand')
  localStorage.setItem('one', JSON.stringify({ enabled: false, shape: 'unknown' }))
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'one' })) })
  expect(view.container.textContent).toBe('Brand')
  expect(view.container.querySelector('.companion')).toBeNull()
  localStorage.removeItem('one')
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'one' })) })
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
})

test('the compact Bonbon tracks activity, accepts a greeting and handles a missing pose without a canvas', async () => {
  const renderPet = (state: Activity) => <CompanionProvider storageKey="one">
    <Companion state={state} size="header" fallback="Brand" />
  </CompanionProvider>
  const view = render(renderPet('idle'))
  const pet = screen.getByRole('button', { name: '摸摸绒糖' })
  const image = pet.querySelector('img')!
  const still = image.src
  view.rerender(renderPet('thinking'))
  expect(image.src).toContain('bonbon-thinking')
  view.rerender(renderPet('error'))
  expect(image.src).toContain('bonbon-error')
  view.rerender(renderPet('idle'))
  expect(image.src).toBe(still)
  const result = await agent.act({ steps: [{ ref: '摸摸绒糖', action: 'press' }] })
  expect(result.ok).toBe(true)
  expect(image.src).toContain('bonbon-laugh')
  fireEvent.error(image)
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(view.container.querySelector('canvas')).toBeNull()
})

test('the switch and arrow keys restore this account’s pet and preserve its choice when disabled', async () => {
  motion.matches = true
  localStorage.setItem('one', JSON.stringify({ enabled: false, shape: 'pebble' }))
  const user = userEvent.setup()
  const view = render(settings())
  expect(screen.getByRole('switch', { name: '助手宠物' }).getAttribute('aria-checked')).toBe('false')
  await user.tab()
  await user.keyboard(' ')
  intersect(true)
  expect(screen.getByRole('radio', { name: '栗子' }).getAttribute('aria-checked')).toBe('true')
  await user.tab()
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('radio', { name: '云朵' }).getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: '云朵' }))
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: '栗子' }))
  await user.keyboard('{ArrowRight}')
  view.rerender(settings('two'))
  expect(screen.getByRole('radio', { name: '绒糖' }).getAttribute('aria-checked')).toBe('true')
  view.rerender(chat())
  intersect(true)
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeTruthy()
  expect(view.container.querySelector('canvas')).toBeNull()
  view.rerender(settings())
  await user.click(screen.getByRole('switch'))
  view.rerender(chat())
  expect(view.container.textContent).toBe('Brand')
  expect(view.container.querySelector('.companion')).toBeNull()
  expect(JSON.parse(localStorage.getItem('one')!)).toEqual({ enabled: false, shape: 'cloud' })
  expect(localStorage.getItem('two')).toBeNull()
})

test('blocked storage still allows a local choice, and changing account resets it', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  const view = render(settings())
  expect(screen.getByRole('radio', { name: '绒糖' }).getAttribute('aria-checked')).toBe('true')
  await userEvent.click(screen.getByRole('switch'))
  expect(screen.queryByRole('radiogroup')).toBeNull()
  view.rerender(settings('two'))
  expect(screen.getByRole('radio', { name: '绒糖' }).getAttribute('aria-checked')).toBe('true')
})

test('ui-sdk greets the default plush, changes its appearance, and toggles it off and on', async () => {
  setLocale('en')
  render(settings())
  expect(screen.getByRole('switch', { name: 'Assistant pet' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('radio', { name: 'Bonbon' }).getAttribute('aria-checked')).toBe('true')
  expect(localStorage.getItem('one')).toBeNull()
  intersect(true)
  const pet = await screen.findByRole('button', { name: 'Pet Bonbon' })
  expect(pet.hasAttribute('aria-disabled')).toBe(false)
  expect(player).toMatchObject({ shape: 'flower', material: 'plush', theme: 'light', state: 'idle' })
  expect(player.expression).toMatchObject({ name: 'Bonbon', eyes: [{ oval: 1 }, { oval: 1 }] })
  expect(player.color).toMatchObject({ name: 'Bonbon' })
  const controls = agent.snapshot().filter(c => !c.offPage && !['more', 'closed'].includes(c.component))
  for (const item of controls) expect(item.label).toBeTruthy()
  expect(controls.map(item => item.label)).toEqual(expect.arrayContaining(['Assistant pet', 'Pet appearance', 'Pet Bonbon']))
  const choices = controls.find(item => item.label === 'Pet appearance')?.items
  expect(choices?.map(item => item.label)).toEqual(['Bonbon', 'Chestnut', 'Cloud', 'Boo'])
  const cloud = choices?.find(item => item.label === 'Cloud')
  expect(cloud).toBeTruthy()
  const greeting = await agent.act({ steps: [{ ref: 'Pet Bonbon', action: 'press' }] })
  expect(greeting.ok, greeting.error?.message).toBe(true)
  expect(play).toHaveBeenCalledWith('laugh')
  document.documentElement.dataset.theme = 'dark'
  await waitFor(() => expect(player.theme).toBe('dark'))
  const result = await agent.act({ steps: [
    { ref: 'Pet appearance', action: 'setValue', args: [cloud!.value] },
    { ref: 'Pet Cloud', action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(player).toMatchObject({ shape: 'cloud', material: 'flat', color: '#87c9b8' })
  expect(play).toHaveBeenCalledWith('hop')
  for (const checked of [false, true]) {
    const toggle = await agent.act({ steps: [{ ref: 'Assistant pet', action: 'setChecked', args: [checked] }] })
    expect(toggle.ok, toggle.error?.message).toBe(true)
    expect(!!screen.queryByRole('radiogroup')).toBe(checked)
  }
  intersect(true)
  act(() => setLocale('zh-CN'))
  expect(await screen.findByRole('button', { name: '摸摸云朵' })).toBeTruthy()
})

test('a damaged preference uses the small plush and both motion preferences can stop the player', async () => {
  localStorage.setItem('one', '{')
  const view = render(chat('waiting', 12, true))
  const frame = view.container.querySelector<HTMLElement>('.companion')!
  expect(frame.style.width).toBe('24px')
  expect(frame.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(frame.querySelector('canvas')).toBeNull()
  view.rerender(chat('working', 12, false))
  intersect(true)
  await screen.findByRole('button', { name: '摸摸绒糖' })
  expect(player).toMatchObject({ size: 24, state: 'work', material: 'plush' })
  const canvas = frame.querySelector('canvas')
  for (const [activity, state, expression] of [
    ['working', 'work', 'focus'], ['waiting', 'listen', 'curious'],
    ['error', 'idle', 'concern'], ['done', 'idle', 'smile'],
  ] as const) {
    view.rerender(chat(activity, 24))
    expect(player).toMatchObject({ state, expression, material: 'plush' })
    expect(frame.dataset.activity).toBe(activity)
    expect(frame.querySelector('canvas')).toBe(canvas)
  }
  view.rerender(chat('done', 24, true))
  expect(frame.querySelector('canvas')).toBeNull()
  expect(frame.querySelector('[data-shape="flower"]')).toBeTruthy()
  motion.matches = true
  view.rerender(chat('error', 24, false))
  intersect(true)
  expect(frame.querySelector('canvas')).toBeNull()
  expect(frame.dataset.activity).toBe('error')
  expect(frame.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(screen.queryByText('Brand')).toBeNull()
})

test('chat uses one canvas, limits pixels and bursts, and resumes on activity or a tap', async () => {
  localStorage.setItem('one', JSON.stringify({ enabled: true, shape: 'ghost' }))
  vi.stubGlobal('devicePixelRatio', 4)
  let tick: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1 })
  const cancel = vi.fn()
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const view = render(chat('idle', 500))
  const frame = view.container.querySelector<HTMLElement>('.companion')!
  expect(frame.style.width).toBe('96px')
  expect(frame.style.getPropertyValue('--companion-side')).toBe('48px')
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

test('a plush material load failure keeps the still even if Bloub reports a usable flat renderer', async () => {
  const view = render(chat())
  intersect(true)
  await screen.findByRole('button', { name: '摸摸绒糖' })
  act(() => {
    player.onMaterialError?.({ phase: 'load', material: 'plush', cause: new Error('offline') })
    player.onRenderStatus?.('ready')
  })
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(view.container.querySelector('canvas')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByText('Brand')).toBeNull()
})

test.each(['error', 'unavailable'] as const)('context recovery and terminal %s restore the chosen portrait', async reason => {
  localStorage.setItem('one', JSON.stringify({ enabled: true, shape: 'cloud' }))
  const view = render(chat())
  intersect(true)
  await screen.findByRole('button', { name: '摸摸云朵' })
  act(() => player.onRenderStatus?.('lost'))
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeTruthy()
  expect(screen.queryByText('Brand')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(player.paused).toBe(true)
  act(() => player.onRenderStatus?.('ready'))
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeNull()
  expect(player.paused).toBe(false)
  act(() => player.onRenderStatus?.(reason))
  expect(screen.queryByText('Brand')).toBeNull()
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeTruthy()
  expect(view.container.querySelector('canvas')).toBeNull()
})
