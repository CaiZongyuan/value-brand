// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { Companion, CompanionProvider } from './index'

const imported = vi.hoisted(() => vi.fn())
vi.mock(import('@meowsora/bloub-react'), async original => {
  imported()
  return original()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('defers the real renderer until visible and falls back if the WebGL context is denied', async () => {
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => motion)
  vi.stubGlobal('ResizeObserver', class {})
  vi.stubGlobal('WebGL2RenderingContext', class {})
  let intersect: (value: boolean) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = value => callback([{ isIntersecting: value }])
    }
    observe() {}
    disconnect() {}
  })
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const view = render(
    <CompanionProvider storageKey="account">
      <Companion state="idle" fallback="Brand" />
    </CompanionProvider>,
  )
  expect(view.container.innerHTML).toBe('Brand')
  localStorage.setItem('account', JSON.stringify({ enabled: true, shape: 'cloud' }))
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'account' })) })
  act(() => intersect(false))
  hidden.mockReturnValue(true)
  act(() => intersect(true))
  motion.matches = true
  hidden.mockReturnValue(false)
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(view.container.querySelector('[data-shape="cloud"]')).toBeTruthy()
  motion.matches = false
  vi.stubGlobal('WebGL2RenderingContext', undefined)
  act(() => { motion.dispatchEvent(new Event('change')) })
  await vi.dynamicImportSettled()
  expect(imported).not.toHaveBeenCalled()
  expect(context).not.toHaveBeenCalled()

  vi.stubGlobal('WebGL2RenderingContext', class {})
  act(() => intersect(true))
  await waitFor(() => expect(context).toHaveBeenCalledWith('webgl2', expect.anything()))
  expect(imported).toHaveBeenCalledOnce()
  expect(screen.getByText('Brand')).toBeTruthy()
  expect(view.container.querySelector('canvas')).toBeNull()
})
