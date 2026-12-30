// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Companion, CompanionProvider } from './index'

const imported = vi.hoisted(() => vi.fn())
vi.mock(import('@meowsora/bloub-react'), async original => {
  imported()
  return original()
})

let motion: EventTarget & { matches: boolean }
let intersect: (value: boolean) => void

beforeEach(() => {
  motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => motion)
  vi.stubGlobal('ResizeObserver', class {})
  vi.stubGlobal('WebGL2RenderingContext', class {})
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = value => callback([{ isIntersecting: value }])
    }
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.doUnmock('./Player')
})

test('defers the real renderer until visible and falls back if the WebGL context is denied', async () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const chat = (reduced: boolean) => (
    <CompanionProvider storageKey="account">
      <Companion state="idle" fallback="Brand" reduced={reduced} />
    </CompanionProvider>
  )
  localStorage.setItem('account', JSON.stringify({ enabled: false, shape: 'pebble' }))
  const view = render(chat(false))
  expect(view.container.innerHTML).toBe('Brand')
  view.rerender(chat(true))
  localStorage.removeItem('account')
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'account' })) })
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  await vi.dynamicImportSettled()
  expect(imported).not.toHaveBeenCalled()
  view.rerender(chat(false))
  act(() => intersect(false))
  hidden.mockReturnValue(true)
  act(() => intersect(true))
  motion.matches = true
  hidden.mockReturnValue(false)
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  motion.matches = false
  vi.stubGlobal('WebGL2RenderingContext', undefined)
  act(() => { motion.dispatchEvent(new Event('change')) })
  await vi.dynamicImportSettled()
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(imported).not.toHaveBeenCalled()
  expect(context).not.toHaveBeenCalled()

  vi.stubGlobal('WebGL2RenderingContext', class {})
  act(() => intersect(true))
  await waitFor(() => expect(context).toHaveBeenCalledWith('webgl2', expect.anything()))
  expect(imported).toHaveBeenCalledOnce()
  await waitFor(() => expect(view.container.querySelector('canvas')).toBeNull())
  expect(view.container.querySelector('[data-shape="flower"]')).toBeTruthy()
  expect(screen.queryByText('Brand')).toBeNull()
})

test('a rejected lazy import leaves the selected still in place', async () => {
  vi.resetModules()
  vi.doMock('./Player', () => { throw new Error('chunk unavailable') })
  const { Companion, CompanionProvider } = await import('./index')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  localStorage.setItem('account', JSON.stringify({ enabled: true, shape: 'pebble' }))
  const onCaughtError = vi.fn()
  const view = render(
    <CompanionProvider storageKey="account">
      <Companion state="thinking" fallback="Brand" />
    </CompanionProvider>,
    { onCaughtError },
  )
  act(() => intersect(true))
  await waitFor(() => expect(onCaughtError).toHaveBeenCalled())
  expect(view.container.querySelector('[data-shape="droplet"]')).toBeTruthy()
  expect(screen.queryByText('Brand')).toBeNull()
  expect(view.container.querySelector('canvas')).toBeNull()
})
