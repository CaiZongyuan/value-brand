// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { NavigationPlugin } from '../../packages/contracts/native-navigation'
import { Button } from '../../packages/ui/controls'
import { MobileNavigationBar } from './Navigation'

const host = vi.hoisted(() => ({
  show: vi.fn<NavigationPlugin['show']>(), dismiss: vi.fn<NavigationPlugin['dismiss']>(),
  addListener: vi.fn<NavigationPlugin['addListener']>(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => true }, registerPlugin: () => host,
}))
vi.mock('./bridge', () => ({ platform: 'android' }))

const remove = vi.fn(async () => {})
const navigate = vi.fn()
const view = (unread = 0, enabled = true) => (
  <MobileNavigationBar enabled={enabled} garden navigate={navigate} tabs={[
    { id: 'chat', label: '助手', selected: false }, { id: 'messages', label: '消息', selected: true, unread },
  ]}>
    <Button onClick={() => navigate('chat')}>助手</Button>
    <Button onClick={() => navigate('messages')}>消息</Button>
  </MobileNavigationBar>
)

beforeEach(() => {
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  vi.stubGlobal('ResizeObserver', class { observe() {}; disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 375, 70))
  host.show.mockResolvedValue({ height: 80 })
  host.dismiss.mockResolvedValue(undefined)
  host.addListener.mockResolvedValue({ remove })
})
afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-keyboard')
  delete document.documentElement.dataset.light
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

test('only the foreground bar accepts enabled destinations and the latest unread revision', async () => {
  const app = render(view())
  const bar = screen.getByRole('navigation')
  await waitFor(() => expect(bar.hasAttribute('data-native')).toBe(true))
  const [_, select] = host.addListener.mock.calls[0]
  const first = host.show.mock.calls[0][0]
  expect(bar.style.getPropertyValue('--native-bar-height')).toBe('80px')
  app.rerender(view(3))
  await waitFor(() => expect(host.show).toHaveBeenCalledTimes(2))
  const last = host.show.mock.calls[1][0]
  expect(last.tabs[1].unread).toBe(3)
  select({ ...first, tab: 'chat' })
  select({ ...last, tab: 'services' })
  expect(navigate).not.toHaveBeenCalled()
  select({ ...last, tab: 'chat' })
  expect(navigate).toHaveBeenCalledExactlyOnceWith('chat')
  document.documentElement.setAttribute('data-keyboard', '')
  await waitFor(() => expect(host.dismiss).toHaveBeenCalledWith({ pageId: first.pageId }))
  document.documentElement.removeAttribute('data-keyboard')
  await waitFor(() => expect(host.show).toHaveBeenCalledTimes(3))
  const reopened = host.show.mock.calls[2][0]
  expect(reopened.pageId).not.toBe(first.pageId)
  const dialog = document.createElement('div')
  dialog.role = 'dialog'
  document.body.append(dialog)
  try {
    await waitFor(() => expect(bar.hasAttribute('data-native')).toBe(false))
    select({ ...reopened, tab: 'chat' })
    expect(navigate).toHaveBeenCalledOnce()
    app.unmount()
    expect(remove).toHaveBeenCalledOnce()
  } finally { dialog.remove() }
})

test('the same mounted bar follows the garden light even away from the home screen', async () => {
  const root = document.documentElement
  root.dataset.light = 'night'
  render(view())
  await waitFor(() => expect(host.show).toHaveBeenCalledOnce())
  const first = host.show.mock.calls[0][0]
  expect(first).toMatchObject({ light: 'night', dark: true })
  root.dataset.light = 'golden'
  await waitFor(() => expect(host.show.mock.calls.at(-1)?.[0]).toMatchObject({
    pageId: first.pageId, light: 'golden', dark: false,
  }))
  expect(host.dismiss).not.toHaveBeenCalled()
})

test('an unsupported native host leaves the UI SDK controls usable and ignores a late layout', async () => {
  let ready!: (value: { height: number }) => void
  host.show.mockReturnValueOnce(new Promise(resolve => { ready = resolve }))
  const app = render(view())
  await waitFor(() => expect(host.show).toHaveBeenCalledOnce())
  app.rerender(view(0, false))
  await act(async () => { ready({ height: 74 }) })
  expect(screen.getByRole('navigation').hasAttribute('data-native')).toBe(false)
  const agent = createAgent()
  expect((await agent.act({ steps: [{ ref: '助手', action: 'press' }] })).ok).toBe(true)
  expect(navigate).toHaveBeenCalledWith('chat')
})
