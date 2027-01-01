// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { syncDesktopChrome } from './desktopChrome'

afterEach(() => {
  delete document.documentElement.dataset.desktopPlatform
  delete document.documentElement.dataset.desktopWco
  delete window.valueBrand
  delete (navigator as { windowControlsOverlay?: unknown }).windowControlsOverlay
})

it('does nothing outside the desktop shell', () => {
  const stop = syncDesktopChrome()
  expect(document.documentElement.dataset.desktopPlatform).toBeUndefined()
  expect(document.documentElement.dataset.desktopWco).toBeUndefined()
  stop()
})

it('tracks platform and windowControlsOverlay geometry changes on Windows', () => {
  const overlay = Object.assign(new EventTarget(), { visible: true })
  Object.defineProperty(navigator, 'windowControlsOverlay', { value: overlay, configurable: true })
  window.valueBrand = {
    defaultServerUrl: '',
    platform: 'win32',
    readSession: async () => null,
    saveSession: async () => {},
    showNotification: async () => false,
    onNotification: () => () => {},
  }

  const stop = syncDesktopChrome()
  expect(document.documentElement.dataset.desktopPlatform).toBe('win32')
  expect(document.documentElement.dataset.desktopWco).toBe('true')

  overlay.visible = false
  overlay.dispatchEvent(new Event('geometrychange'))
  expect(document.documentElement.dataset.desktopWco).toBeUndefined()

  overlay.visible = true
  overlay.dispatchEvent(new Event('geometrychange'))
  expect(document.documentElement.dataset.desktopWco).toBe('true')

  stop()
  expect(document.documentElement.dataset.desktopPlatform).toBeUndefined()
  expect(document.documentElement.dataset.desktopWco).toBeUndefined()
})
