import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { runWidget } from './sandbox.ts'
import { widgetLimits, type WidgetEvent } from './types.ts'
import type { WidgetReply, WidgetRequest } from './engine.ts'

const init: WidgetEvent = { type: 'init', name: '', value: null }
const output = { state: {}, html: '<p>ok</p>' }
const workers: TestWorker[] = []

class TestWorker {
  onmessage?: (event: { data: WidgetReply }) => void
  onerror?: () => void
  postMessage = vi.fn<(data: WidgetRequest) => void>()
  terminate = vi.fn()

  constructor(url: URL, options: WorkerOptions) {
    expect(url.pathname).toMatch(/engine.worker.ts$/)
    expect(options.type).toBe('module')
    workers.push(this)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('Worker', TestWorker)
  workers.length = 0
})

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('queues snapshots, reuses an idle worker and discards it after inactivity', async () => {
  const first = runWidget('first', {}, init)
  const original = { rows: [1] }
  const second = runWidget('second', original, { type: 'input', name: 'amount', value: '9' })
  original.rows.push(2)
  const [worker] = workers
  expect(workers).toHaveLength(1)
  expect(worker.postMessage).toHaveBeenCalledOnce()
  worker.onmessage?.({ data: { error: '脚本无效' } })
  await expect(first).rejects.toThrow('脚本无效')
  expect(worker.postMessage).toHaveBeenCalledTimes(2)
  const [snapshot] = worker.postMessage.mock.calls[1]
  expect(JSON.parse(snapshot.stateText)).toEqual({ rows: [1], amount: '9' })
  worker.onmessage?.({ data: { output } })
  await expect(second).resolves.toEqual(output)
  vi.advanceTimersByTime(29_000)
  const third = runWidget('third', {}, init)
  vi.advanceTimersByTime(1_000)
  expect(worker.terminate).not.toHaveBeenCalled()
  worker.onmessage?.({ data: { output } })
  await expect(third).resolves.toEqual(output)
  vi.advanceTimersByTime(30_000)
  expect(worker.terminate).toHaveBeenCalledOnce()
})

test('handles cancellation before dispatch, in the queue and during execution without accepting late replies', async () => {
  await expect(runWidget('early', {}, init, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers).toHaveLength(0)
  const active = new AbortController()
  const waiting = new AbortController()
  const first = runWidget('active', {}, init, active.signal)
  const second = runWidget('cancelled', {}, init, waiting.signal)
  const third = runWidget('next', {}, init)
  waiting.abort()
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers[0].terminate).not.toHaveBeenCalled()
  active.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  expect(workers[1].postMessage.mock.calls[0][0].html).toBe('next')
  workers[0].onmessage?.({ data: { error: 'late' } })
  workers[1].onmessage?.({ data: { output } })
  await expect(third).resolves.toEqual(output)
})

test('terminates stalled and failed workers and allows the next run to succeed', async () => {
  const stalled = runWidget('stall', {}, init)
  const failed = runWidget('fail', {}, init)
  const recovered = runWidget('retry', {}, init)
  vi.advanceTimersByTime(5_000)
  await expect(stalled).rejects.toMatchObject({ name: 'TimeoutError' })
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  workers[1].onerror?.()
  await expect(failed).rejects.toThrow('无法运行本机应用')
  expect(workers[1].terminate).toHaveBeenCalledOnce()
  workers[2].onmessage?.({ data: { output } })
  await expect(recovered).resolves.toEqual(output)
})

test('page exit stops active and pending jobs and clears the idle timer', async () => {
  const first = runWidget('one', {}, init)
  const second = runWidget('two', {}, init)
  window.dispatchEvent(new Event('pagehide'))
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  expect(workers[0].postMessage).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  const next = runWidget('new page', {}, init)
  workers[1].onmessage?.({ data: { output } })
  await expect(next).resolves.toEqual(output)
  window.dispatchEvent(new Event('pagehide'))
  expect(workers[1].terminate).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test('rejects malformed or oversized data before sending it to a worker', async () => {
  const cyclic: Record<string, unknown> = {}
  cyclic.loop = cyclic
  const get = vi.fn(() => 'inaccessible')
  const large = '中'.repeat(widgetLimits.state / 2)
  for (const state of [
    cyclic, { x: new Date() }, { x: undefined }, { x: NaN }, { x: BigInt(1) }, { x: Array(3) },
    Object.defineProperty({}, 'x', { get }), { x: [{ ['__proto__']: 0 }] }, { x: { constructor: 1 } }, { large },
  ]) await expect(runWidget('', state, init)).rejects.toThrow()
  expect(get).not.toHaveBeenCalled()
  await expect(runWidget('x'.repeat(widgetLimits.html + 1), {}, init)).rejects.toThrow(/过大/)
  await expect(runWidget('旅'.repeat(widgetLimits.html / 2), {}, init)).rejects.toThrow(/过大/)
  for (const name of ['__proto__', 'constructor', 'prototype', ' ']) {
    await expect(runWidget('', {}, { type: 'input', name, value: 'x' })).rejects.toThrow()
  }
  await expect(runWidget('', {}, { type: 'input', name: 'x', value: {} })).rejects.toThrow()
  await expect(runWidget('', {}, { type: 'plugin', name: 'web', value: large })).rejects.toThrow(/过大/)
  expect(workers).toHaveLength(0)
})
