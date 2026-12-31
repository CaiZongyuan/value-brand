// @vitest-environment jsdom
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api, Change, SyncPage } from '../contracts/index.ts'
import type { NativeSyncPlugin } from '../contracts/native-sync.ts'
import { follow, HttpError } from './index.ts'

const socket = new EventEmitter()
vi.mock('centrifuge', () => ({
  Centrifuge: class {
    on = socket.on.bind(socket)
    connect() { socket.emit('connecting') }
    disconnect() { socket.emit('disconnected') }
  },
}))

const session = {
  server: 'https://example.test', serverId: 'server', token: '',
  user: { id: 'alice', role: 'user' as const, name: 'Alice', email: '' },
}
const info = { id: 'server', name: 'local', version: 1, community: true, development: false, realtime: null, model: null }
const storageKey = 'vb.sync:https://example.test:server:alice'
const sync = vi.fn(async (_path: string, _init?: RequestInit): Promise<SyncPage> => ({ changes: [], cursor: 0, more: false }))
const change = vi.fn()
const status = vi.fn()
const tick = (ms = 120) => vi.advanceTimersByTimeAsync(ms)
const publish = (seq: number) => socket.emit('publication', { data: { seq } })
const page = (...changes: Change[]) => ({ changes, cursor: changes.at(-1)!.seq, more: false })
let stop: () => void

function pendingPage() {
  let resolve!: (value: SyncPage) => void
  const promise = new Promise<SyncPage>(done => { resolve = done })
  return { promise, resolve }
}

function start(native = false) {
  stop = follow(sync as Api, session, info, change, status, native)
  socket.emit('connected')
  socket.emit('subscribed')
}

function nativeSync(cursor: number) {
  const host = {
    openSync: vi.fn<NativeSyncPlugin['openSync']>().mockResolvedValue({ cursor, generation: 'current' }),
    syncPage: vi.fn<NativeSyncPlugin['syncPage']>(),
    commitSync: vi.fn<NativeSyncPlugin['commitSync']>().mockResolvedValue({ committed: true }),
  }
  const expire = vi.fn()
  stop = follow(sync as Api, session, info, change, status, true, { host, expire })
  socket.emit('connected')
  return { host, expire }
}
function visible(value: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(!value)
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  stop()
  socket.removeAllListeners()
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('one startup pull, infrequent connected checks, fast fallback, no hidden web or offline polling', async () => {
  start()
  await tick(60000)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(status).toHaveBeenLastCalledWith('online')
  socket.emit('connecting')
  await tick(4300)
  expect(sync).toHaveBeenCalledTimes(4)
  expect(status).toHaveBeenLastCalledWith('sync')
  visible(false)
  publish(1)
  await tick(60000)
  expect(sync).toHaveBeenCalledTimes(4)
  visible(true)
  window.dispatchEvent(new Event('online'))
  socket.emit('connected')
  socket.emit('subscribed')
  await tick()
  expect(sync).toHaveBeenCalledTimes(5)
  expect(change).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('offline'))
  await tick(60000)
  expect(status).toHaveBeenLastCalledWith('offline')
  expect(sync).toHaveBeenCalledTimes(5)
})

test('merge room keys across pages and skip replayed hints including those covered in flight', async () => {
  const first = { seq: 1, kind: 'conversation', key: 'one' }
  const second = { seq: 2, kind: 'conversation', key: 'two' }
  const third = { seq: 3, kind: 'device', key: 'local' }
  const gate = pendingPage()
  sync.mockResolvedValueOnce({ ...page(first), more: true }).mockReturnValueOnce(gate.promise)
  start()
  await tick()
  expect(sync.mock.calls.map(([path]) => path)).toEqual(['/api/sync?after=0&compact=1', '/api/sync?after=1&compact=1'])
  expect(localStorage.getItem(storageKey)).toBeNull()
  publish(2)
  publish(3)
  await tick()
  gate.resolve(page(second, third))
  await tick(500)
  publish(1)
  publish(3)
  await tick()
  expect(sync).toHaveBeenCalledTimes(2)
  expect(localStorage.getItem(storageKey)).toBe('3')
  expect(change).toHaveBeenCalledExactlyOnceWith(new Set(['conversation', 'device']),
    new Map([['conversation', new Set(['one', 'two'])], ['device', new Set(['local'])]]))
})

test('a new sequence beyond the response queues one pull, a stale cursor resets, logout fences late pages', async () => {
  localStorage.setItem(storageKey, '90')
  const gate = pendingPage()
  const late = pendingPage()
  sync.mockRejectedValueOnce(new HttpError('reset', 409)).mockReturnValueOnce(gate.promise).mockReturnValueOnce(late.promise)
  start()
  await tick(240)
  expect(change).toHaveBeenCalledWith(new Set())
  expect(localStorage.getItem(storageKey)).toBeNull()
  publish(5)
  publish(6)
  gate.resolve(page({ seq: 4, kind: 'poll', key: 'poll' }))
  await tick(241)
  expect(sync.mock.calls.map(([path]) => path)).toEqual(['/api/sync?after=90&compact=1', '/api/sync?after=0&compact=1', '/api/sync?after=4&compact=1'])
  stop()
  expect(sync.mock.calls[2][1]?.signal?.aborted).toBe(true)
  late.resolve(page({ seq: 6, kind: 'conversation', key: 'late' }))
  await tick(60000)
  expect(localStorage.getItem(storageKey)).toBe('4')
  expect(change).toHaveBeenCalledTimes(2)
})

test('native background publications still wake unread notifications without idle polling', async () => {
  start(true)
  await tick()
  visible(false)
  sync.mockResolvedValueOnce(page({ seq: 1, kind: 'conversation', key: 'group' }))
  publish(1)
  await tick(60000)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(change).toHaveBeenCalledOnce()
  visible(true)
  await tick()
  expect(sync.mock.calls.at(-1)?.[0]).toBe('/api/sync?after=1&compact=1')
})

test('native sync uses one account checkpoint for the full batch and leaves the old Web cursor available for rollback', async () => {
  localStorage.setItem(storageKey, '88')
  const { host } = nativeSync(7)
  const first = page({ seq: 8, kind: 'removed', key: 'a' })
  const second = page({ seq: 9, kind: 'conversation', key: 'b' })
  host.syncPage.mockResolvedValueOnce({ status: 200, page: { ...first, more: true } })
    .mockResolvedValueOnce({ status: 200, page: second })
  await tick()
  const owner = { server: session.server, serverId: info.id, userId: session.user.id }
  expect(host.openSync).toHaveBeenCalledExactlyOnceWith(owner)
  expect(host.syncPage.mock.calls.map(([args]) => args.after)).toEqual([7, 8])
  expect(change).toHaveBeenCalledExactlyOnceWith(new Set(['removed', 'conversation']), expect.any(Map))
  expect(host.commitSync).toHaveBeenCalledExactlyOnceWith({ ...owner, generation: 'current', expected: 7, cursor: 9 })
  expect(sync).not.toHaveBeenCalled()
  expect(localStorage.getItem(storageKey)).toBe('88')
})

test('a rejected native checkpoint is reopened and a stale server cursor is reset before replay', async () => {
  const { host } = nativeSync(9)
  host.openSync.mockResolvedValueOnce({ generation: 'current', cursor: 9 })
    .mockResolvedValueOnce({ generation: 'current', cursor: 14 })
  host.syncPage.mockResolvedValueOnce({ status: 200, page: page({ seq: 12, kind: 'conversation', key: 'a' }) })
    .mockResolvedValueOnce({ status: 409 }).mockResolvedValueOnce({ status: 200, page: { changes: [], cursor: 0, more: false } })
  host.commitSync.mockResolvedValueOnce({ committed: false })
  await tick(4600)
  expect(host.syncPage.mock.calls.map(([args]) => args.after)).toEqual([9, 14, 0])
  expect(host.commitSync.mock.calls.map(([args]) => [args.expected, args.cursor])).toEqual([[9, 12], [14, 0]])
  expect(status).toHaveBeenLastCalledWith('online')
})

test('a late 401 from a retired native session cannot expire the next account', async () => {
  const { host, expire } = nativeSync(0)
  let finish!: () => void
  host.syncPage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: 401 }) }))
  await tick()
  stop()
  finish()
  await tick()
  expect(expire).not.toHaveBeenCalled()
  expect(host.commitSync).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
})

test('outage retries back off despite publication bursts, then a successful pull restores delivery', async () => {
  sync.mockRejectedValueOnce(new HttpError('unavailable', 503)).mockRejectedValueOnce(new HttpError('busy', 429))
  start()
  await tick()
  expect(status).toHaveBeenLastCalledWith('offline')
  publish(1)
  await tick(4120)
  publish(2)
  await tick(8000)
  expect(sync).toHaveBeenCalledTimes(2)
  sync.mockResolvedValueOnce(page({ seq: 2, kind: 'conversation', key: 'one' }))
  await tick()
  expect(status).toHaveBeenLastCalledWith('online')
  expect(change).toHaveBeenCalledOnce()
  publish(3)
  await tick()
  expect(sync.mock.calls.at(-1)?.[0]).toBe('/api/sync?after=2&compact=1')
})
