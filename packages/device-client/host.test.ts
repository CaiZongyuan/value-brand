// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api } from '../contracts'
import type { DeviceJob, DeviceRunner } from '../contracts/device'
import { createDeviceHost, type HostState } from './host'

const job: DeviceJob = {
  runId: 'run-1',
  deviceId: 'phone',
  roomId: 'main',
  lease: 'lease-1',
  prompt: 'time',
  tools: [],
  allowHandoff: true,
}
const registration = { platform: 'android', name: 'Phone', tools: ['device_time', 'device_notes'] } as const
let host: ReturnType<typeof createDeviceHost>
let hidden = false
beforeEach(() => {
  vi.useFakeTimers()
  hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
})
afterEach(() => {
  host?.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function start(runner: DeviceRunner, releasing?: Promise<void>) {
  const requests: { path: string; body: Record<string, unknown> }[] = []
  const states: HostState[] = []
  const failed = vi.fn()
  let claimed = false
  const api: Api = async <T>(path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) })
    if (path.endsWith('/release')) await releasing
    if (path.endsWith('/register'))
      return { ...registration, id: 'phone', online: true, lastSeen: Date.now() } as T
    if (path.endsWith('/claim')) {
      const result = { job: claimed ? null : job }
      claimed = true
      return result as T
    }
    if (path.endsWith('/step')) return { kind: 'done' } as T
    return { ok: true } as T
  }
  host = createDeviceHost({
    api,
    registration: { ...registration, tools: [...registration.tools] },
    identity: 'server:instance:person',
    runner,
    change: (state) => states.push(state),
    failed,
  })
  return { states, requests, failed }
}

test('runs once despite repeated wakeups, only dispatches declared local tools and acknowledges finish', async () => {
  const results: string[] = []
  const { requests, failed } = start(async (_job, _scope, hooks) => {
    host.wake()
    const time = await hooks.local({ id: 'clock', name: 'device_time', args: {} })
    results.push(JSON.parse(time.text).zone)
    const invalid = await hooks.local({ id: 'files', name: 'folder_list', args: {} })
    expect(invalid.error).toBe(true)
    await hooks.step({ kind: 'finish' })
  })
  await vi.advanceTimersByTimeAsync(1000)
  expect(results).toEqual([Intl.DateTimeFormat().resolvedOptions().timeZone])
  expect(requests.filter((row) => row.path.endsWith('/step'))).toEqual([
    {
      path: '/api/device-runs/run-1/step',
      body: { deviceId: 'phone', lease: 'lease-1', step: { kind: 'finish' } },
    },
  ])
  expect(failed).not.toHaveBeenCalled()
})

test('a quick unlock waits for the previous lease to end across duplicate visibility events', async () => {
  let finish!: () => void
  const releasing = new Promise<void>(resolve => { finish = resolve })
  const { requests } = start(async (_job, _scope, hooks) => {
    await hooks.local({ id: 'notes', name: 'device_notes', args: {} })
  }, releasing)
  await vi.advanceTimersByTimeAsync(1)
  for (const visible of [false, true, false, true]) {
    hidden = !visible
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event(visible ? 'pageshow' : 'pagehide'))
    host.wake()
    await vi.advanceTimersByTimeAsync(20)
  }
  expect(requests.map(row => row.path.split('/').at(-1))).toEqual(['register', 'claim', 'release'])
  finish()
  await vi.advanceTimersByTimeAsync(5)
  expect(requests.map(row => row.path.split('/').at(-1))).toEqual(['register', 'claim', 'release', 'claim'])
})

test('background cancels a pending preview and ignores its late confirmation', async () => {
  const { states, requests, failed } = start(async (_job, _scope, hooks) => {
    const local = await hooks.local({ id: 'notes', name: 'device_notes', args: {} })
    await hooks.step({ kind: 'tool', callId: 'notes', local })
  })
  await vi.advanceTimersByTimeAsync(7000)
  const prompt = states.at(-1)?.approval
  expect(prompt).toBeDefined()
  expect(requests.some((row) => row.path.endsWith('/ping'))).toBe(true)
  hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  prompt!.resolve({ text: 'private' })
  await vi.advanceTimersByTimeAsync(30000)
  expect(requests.at(-1)?.body).toEqual({ lease: 'lease-1', deviceId: 'phone', reason: 'background' })
  expect(requests.some((row) => row.path.endsWith('/step'))).toBe(false)
  expect(failed).not.toHaveBeenCalled()
  hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(1)
  expect(requests.at(-1)?.path).toBe('/api/devices/phone/claim')
})
