import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '../../packages/client-runtime'
import { verifySession } from './session'

const host = vi.hoisted(() => ({ verify: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => host,
  Capacitor: { isPluginAvailable: (name: string) => name === 'FiolySession' },
}))
const saved: Session = {
  server: 'https://mobile.example.test', serverId: 'original', token: 'test-only',
  user: { id: 'user-a', email: 'user-a@example.test', name: 'A', role: 'user' },
}
const info = { id: 'original', version: 1 }
const request = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test.each(['verified', 'offline', 'expired', 'changed'])('native restore returns %s with no duplicate Web requests', async status => {
  const expected = status === 'verified' ? { status, info, user: saved.user } : { status }
  host.verify.mockResolvedValue(expected)
  expect(await verifySession(saved, saved.server, new AbortController().signal)).toEqual(expected)
  expect(host.verify).toHaveBeenCalledWith({ server: saved.server, serverId: saved.serverId, userId: saved.user.id })
  expect(request).not.toHaveBeenCalled()
})

test('the fallback never attaches the saved token to a replaced instance', async () => {
  host.verify.mockResolvedValue({ status: 'unavailable' })
  request.mockResolvedValueOnce(Response.json({ ...info, id: 'other' }))
  expect(await verifySession(saved, saved.server, new AbortController().signal)).toEqual({ status: 'expired' })
  expect(request).toHaveBeenCalledOnce()
  expect(new Headers(request.mock.calls[0][1]?.headers).get('authorization')).toBeNull()
})

test('an expired deadline cannot restore a late native response', async () => {
  const lifetime = new AbortController()
  host.verify.mockResolvedValue({ status: 'verified', info, user: saved.user })
  const result = verifySession(saved, saved.server, lifetime.signal)
  lifetime.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})
