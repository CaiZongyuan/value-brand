// @vitest-environment jsdom
import { screen } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '../../packages/client-runtime'

const original: Session = {
  server: 'https://one.test', serverId: 'one', token: 'old-session',
  user: { id: 'alice', name: 'Alice', email: 'alice@example.test', role: 'user' },
}
let stored: string | null
const saveSession = vi.fn(async (value: string | null) => { stored = value })
const verify = vi.fn(async ({ serverId }: { serverId: string }) => ({
  status: 'verified', info: { id: serverId, version: 1 }, user: original.user,
}))
let signOut: () => void
let login: (session: Session) => Promise<void>

vi.mock('react-dom/client', { spy: true })
vi.mock('../mobile/bridge', () => ({
  platform: 'ios', defaultServerUrl: original.server, updateAppearance: vi.fn(),
  readSession: async () => stored, saveSession,
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios', isPluginAvailable: (name: string) => name === 'FiolySession' },
  registerPlugin: () => ({ verify }),
}))
vi.mock('./Workspace', () => ({
  Workspace(props: { signOut: () => void }) {
    signOut = props.signOut
    return 'workspace'
  },
}))
vi.mock('./Login', () => ({
  Login(props: { onLogin(session: Session, info: object): Promise<void>; offline?: unknown }) {
    login = session => props.onLogin(session, { id: session.serverId, version: 1 })
    return props.offline ? 'offline' : 'login'
  },
}))

async function close() {
  const { createRoot } = await import('react-dom/client')
  vi.mocked(createRoot).mock.results.at(-1)?.value.unmount()
  document.body.replaceChildren()
  vi.resetModules()
}

async function start() {
  document.body.innerHTML = '<div id="root"></div>'
  await import('./main')
  return (await screen.findByText(/^(workspace|login|offline)$/)).textContent
}

beforeEach(() => {
  stored = JSON.stringify(original)
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
})

afterEach(async () => {
  await close()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('local sign-out survives failed native deletes and retries before any online or offline restore', async () => {
  expect(await start()).toBe('workspace')
  saveSession.mockRejectedValueOnce(new Error('locked')).mockRejectedValueOnce(new Error('still locked'))
  signOut()
  await screen.findByText('login')
  expect(stored).toBe(JSON.stringify(original))
  expect(JSON.stringify(localStorage)).not.toContain(original.token)
  await close()
  expect(await start()).toBe('login')
  expect(stored).toBe(JSON.stringify(original))
  await close()
  expect(await start()).toBe('login')
  expect(stored).toBeNull()
  expect(verify).toHaveBeenCalledOnce()
})

test('a failed replacement login leaves the old profile locked even while offline', async () => {
  expect(await start()).toBe('workspace')
  saveSession.mockRejectedValue(new Error('locked'))
  signOut()
  await screen.findByText('login')
  await expect(login({ ...original, token: 'replacement' })).rejects.toThrow('locked')
  await close()
  verify.mockResolvedValue({ status: 'offline', info: { id: original.serverId, version: 1 }, user: original.user })
  expect(await start()).toBe('login')
  expect(verify).toHaveBeenCalledOnce()
})

test('sign-in waits for an outstanding delete and ignores late sign-out from the previous login', async () => {
  expect(await start()).toBe('workspace')
  const leave = signOut
  let finish!: () => void
  saveSession.mockImplementationOnce(() => new Promise<void>(resolve => {
    finish = () => {
      stored = null
      resolve()
    }
  }))
  leave()
  await screen.findByText('login')
  const next = { ...original, token: 'replacement' }
  const saving = login(next)
  await Promise.resolve()
  expect(saveSession).toHaveBeenCalledOnce()
  finish()
  await saving
  await screen.findByText('workspace')
  leave()
  expect(saveSession).toHaveBeenCalledTimes(2)
  expect(JSON.parse(stored!)).toMatchObject(next)
  await close()
  expect(await start()).toBe('workspace')
})

test('a pending logout never deletes a different instance with the same account', async () => {
  expect(await start()).toBe('workspace')
  saveSession.mockRejectedValueOnce(new Error('locked'))
  signOut()
  await screen.findByText('login')
  await close()
  stored = JSON.stringify({ ...original, serverId: 'two' })
  expect(await start()).toBe('workspace')
  expect(saveSession).toHaveBeenCalledOnce()
})

test('interruption after replacing the credentials cannot apply a stale logout to the new login', async () => {
  expect(await start()).toBe('workspace')
  saveSession.mockRejectedValueOnce(new Error('locked'))
  signOut()
  await screen.findByText('login')
  const snapshot = { ...localStorage }
  await login({ ...original, token: 'replacement' })
  await close()
  for (const [key, value] of Object.entries(snapshot)) localStorage.setItem(key, value)
  expect(await start()).toBe('workspace')
  expect(saveSession).toHaveBeenCalledTimes(2)
})

test.each(['expired', 'changed'])('a late %s response cannot open the previous offline profile', async status => {
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  verify.mockImplementationOnce(async () => {
    deadline.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
    return { status, info: { id: original.serverId, version: 1 }, user: original.user }
  })
  expect(await start()).toBe('login')
  expect(saveSession).toHaveBeenCalledTimes(status === 'expired' ? 1 : 0)
})
