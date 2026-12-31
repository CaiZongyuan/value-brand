// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from '../../packages/contracts'
import { registerPush } from './push'

const host = vi.hoisted(() => ({ status: vi.fn(), addListener: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => host,
  Capacitor: { isPluginAvailable: (name: string) => name === 'FiolyPush' },
}))

const owner = { server: 'https://example.test', serverId: 'x', userId: 'person' }
const registration = { enabled: true, generation: crypto.randomUUID(), token: 'device-token' }
afterEach(() => vi.resetAllMocks())

test('push setup is optional, coalesces refresh callbacks and retires after permission changes', async () => {
  const api = vi.fn(async () => null)
  const active = vi.fn()
  const options = { ...owner, api: api as Api }
  expect(registerPush('android', options, active)).toBeUndefined()
  expect(host.addListener).not.toHaveBeenCalled()
  const remove = vi.fn(async () => {})
  host.addListener.mockResolvedValue({ remove })
  host.status.mockResolvedValue(registration)
  const close = registerPush('android', { ...options, platforms: ['android'] }, active)!
  try {
    await vi.waitFor(() => expect(active).toHaveBeenCalledWith(true))
    expect(host.status).toHaveBeenCalledWith(owner)
    const changed = host.addListener.mock.calls[0][1]
    changed()
    changed()
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(host.status).toHaveBeenCalledTimes(3))
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/mobile/push', expect.objectContaining({ method: 'PUT' }))
    host.status.mockResolvedValue({ enabled: false })
    changed()
    await vi.waitFor(() => expect(active).toHaveBeenLastCalledWith(false))
    expect(api).toHaveBeenLastCalledWith('/api/mobile/push', expect.objectContaining({ method: 'DELETE' }))
  } finally {
    close()
  }
  expect(remove).toHaveBeenCalledOnce()
})

test('a token received after switching away cannot register with the previous account', async () => {
  const api = vi.fn()
  const active = vi.fn()
  let resolve!: (value: typeof registration) => void
  const pending = new Promise<typeof registration>(done => { resolve = done })
  host.addListener.mockResolvedValue({ remove: async () => {} })
  host.status.mockReturnValue(pending)
  const close = registerPush('ios', { ...owner, api, platforms: ['ios'] }, active)!
  await vi.waitFor(() => expect(host.status).toHaveBeenCalledOnce())
  close()
  resolve(registration)
  await pending
  expect(api).not.toHaveBeenCalled()
  expect(active).not.toHaveBeenCalledWith(true)
})
