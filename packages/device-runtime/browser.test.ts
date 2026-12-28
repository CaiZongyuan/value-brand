import { afterEach, expect, it, vi } from 'vitest'
import type { DeviceHooks, DeviceJob, DeviceOutcome, RunnerEvent } from '../contracts/device.ts'
import { runBrowser } from './browser.ts'
import type { WorkerCommand } from './worker.ts'

const job: DeviceJob = {
  runId: 'run', roomId: 'private-room', deviceId: 'my-device', lease: 'secret-lease',
  allowHandoff: false, prompt: 'What time is it?', tools: [{ name: 'device_time', description: 'time', parameters: {} }],
}
const scope = 'host-only-storage-key'
const orphan = 'value-brand:pi:' + 'a'.repeat(64)
const busy = 'value-brand:pi:' + 'b'.repeat(64)

function setup() {
  const workers: WorkerStub[] = []
  class WorkerStub {
    postMessage = vi.fn<(command: WorkerCommand) => void>()
    terminate = vi.fn()
    onmessage!: (event: { data: RunnerEvent }) => Promise<void>
    onerror!: () => void
    constructor() { workers.push(this) }
  }
  const deleteDatabase = vi.fn((_name: string) => {
    const request = { onsuccess: () => {} }
    queueMicrotask(() => request.onsuccess())
    return request
  })
  vi.stubGlobal('indexedDB', {
    deleteDatabase,
    databases: async () => [{ name: orphan }, { name: busy }, { name: 'other-app' }],
  })
  vi.stubGlobal('Worker', WorkerStub)
  vi.stubGlobal('window', new EventTarget())
  const controller = new AbortController()
  const hooks = { local: vi.fn<DeviceHooks['local']>(), step: vi.fn<DeviceHooks['step']>() }
  const run = () => runBrowser(job, scope, hooks, controller.signal)
  return { workers, deleteDatabase, controller, hooks, run }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('isolates the worker, refuses duplicate Web Locks and deletes only unowned Pi databases', async () => {
  const { workers, deleteDatabase, hooks, run } = setup()
  await navigator.locks.request(busy, async () => {
    const first = run()
    await vi.waitFor(() => expect(workers).toHaveLength(1))
    const worker = workers[0]
    const start = worker.postMessage.mock.calls[0][0]
    if (start.type !== 'start') throw new Error('expected a start command')
    expect(start.job).toEqual({ runId: job.runId, prompt: job.prompt, tools: job.tools })
    expect(start.database).toMatch(/^value-brand:pi:[a-f0-9]{64}$/)
    expect(JSON.stringify(start)).not.toContain(scope)
    await expect(run()).rejects.toMatchObject({ name: 'InvalidStateError' })
    expect(workers).toHaveLength(1)
    expect(deleteDatabase.mock.calls.flat()).toEqual([orphan])

    const step = { kind: 'generate' as const, round: 0 }
    const value = { kind: 'turn' as const, turn: { text: 'ok', calls: [] } }
    hooks.step.mockResolvedValue(value)
    await worker.onmessage({ data: { type: 'step', id: 1, step } })
    expect(hooks.step).toHaveBeenCalledExactlyOnceWith(step)
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'reply', id: 1, value })
    await worker.onmessage({ data: { type: 'complete' } })
    await first
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(deleteDatabase.mock.calls.flat()).toEqual([orphan, start.database])
    await navigator.locks.request(start.database, { ifAvailable: true }, lock => { expect(lock).toBeTruthy() })
  })
})

it('ignores a late host reply across abort and reclaim', async () => {
  const { workers, controller, hooks, run } = setup()
  let approve: (value: DeviceOutcome) => void
  hooks.local.mockImplementation(() => new Promise(resolve => { approve = resolve }))
  const task = run()
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  const call = { id: 'time', name: 'device_time', args: {} }
  const pending = workers[0].onmessage({ data: { type: 'local', id: 1, call } })
  expect(hooks.local).toHaveBeenCalledExactlyOnceWith(call)
  controller.abort()
  await expect(task).rejects.toMatchObject({ name: 'AbortError' })
  await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  const second = runBrowser({ ...job, lease: 'reclaimed' }, scope, hooks, new AbortController().signal)
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  approve!({ text: 'late' })
  await pending
  expect(workers[0].postMessage).toHaveBeenCalledOnce()
  expect(workers[1].postMessage).toHaveBeenCalledOnce()
  await workers[1].onmessage({ data: { type: 'complete' } })
  await second
})

it.each(['pagehide', 'timeout', 'worker error'])('terminates the worker and releases storage on %s', async reason => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { workers, deleteDatabase, run } = setup()
  const task = run()
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  const worker = workers[0]
  const start = worker.postMessage.mock.calls[0][0]
  if (start.type !== 'start') throw new Error('expected a start command')
  if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  if (reason === 'timeout') vi.advanceTimersByTime(180_000)
  if (reason === 'worker error') worker.onerror()
  await expect(task).rejects.toThrow()
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(deleteDatabase).toHaveBeenCalledWith(start.database)
  expect(vi.getTimerCount()).toBe(0)
})
