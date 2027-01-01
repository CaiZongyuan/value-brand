// @vitest-environment jsdom
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api, Change, SyncPage } from '../contracts/index.ts'
import type { NativeSyncPlugin } from '../contracts/native-sync.ts'
import { createClient, follow, HttpError } from './index.ts'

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
const streaming = { ...info, capabilities: { realtimeSse: true } }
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

function stream() {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller }, cancel })
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
    send: (text: string) => source.enqueue(new TextEncoder().encode(text)),
    close: () => source.close(),
    cancel,
  }
}

async function start(native = false) {
  stop = follow(sync as Api, session, info, change, status, native)
  await vi.advanceTimersByTimeAsync(0)
  socket.emit('connected')
  socket.emit('subscribed')
}

async function nativeSync(cursor: number, sse = false) {
  const host = {
    openSync: vi.fn<NativeSyncPlugin['openSync']>().mockResolvedValue({ cursor, generation: 'current' }),
    syncPage: vi.fn<NativeSyncPlugin['syncPage']>(),
    commitSync: vi.fn<NativeSyncPlugin['commitSync']>().mockResolvedValue({ committed: true }),
  }
  const expire = vi.fn()
  stop = follow(sync as Api, { ...session, token: 'installed' }, sse ? streaming : info, change, status, true, { host, expire })
  if (!sse) {
    await vi.advanceTimersByTimeAsync(0)
    socket.emit('connected')
  }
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
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('one startup pull, infrequent connected checks, fast fallback, no hidden web or offline polling', async () => {
  await start()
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

test.each([
  { changes: [], cursor: 7, more: false },
  { changes: [{ seq: 6, kind: 'removed', key: 'room' }], cursor: 7, more: false },
  page({ seq: 7, kind: 'removed', key: 'room' }, { seq: 6, kind: 'conversation', key: 'room' }),
  page({ seq: 6, kind: 'removed', key: 'room' }, { seq: 6, kind: 'conversation', key: 'room' }),
])('keeps the last checkpoint on malformed compact pages %#', async invalid => {
  const { host } = await nativeSync(5)
  const recovery = page({ seq: 9, kind: 'removed', key: 'room' })
  host.syncPage.mockResolvedValueOnce({ status: 200, page: invalid })
    .mockResolvedValueOnce({ status: 200, page: recovery })
  await tick()
  expect(change).not.toHaveBeenCalled()
  expect(host.commitSync).not.toHaveBeenCalled()
  await tick(4120)
  expect(host.syncPage.mock.calls.map(([args]) => args.after)).toEqual([5, 5])
  expect(host.commitSync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expected: 5, cursor: 9 }))
})

test('merge room keys across pages and skip replayed hints including those covered in flight', async () => {
  const first = { seq: 1, kind: 'conversation', key: 'one' }
  const second = { seq: 2, kind: 'conversation', key: 'two' }
  const third = { seq: 3, kind: 'device', key: 'local' }
  const gate = pendingPage()
  sync.mockResolvedValueOnce({ ...page(first), more: true }).mockReturnValueOnce(gate.promise)
  await start()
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
  await start()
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
  await start(true)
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
  const { host } = await nativeSync(7)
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
  const { host } = await nativeSync(9)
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
  const { host, expire } = await nativeSync(0)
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
  await start()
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

test('SSE uses Web credentials, parses complete chunked frames and merges reordered hints', async () => {
  const feed = stream()
  const request = vi.fn<typeof fetch>().mockResolvedValue(feed.response)
  vi.stubGlobal('fetch', request)
  stop = follow(sync as Api, session, streaming, change, status)
  feed.send('data: {"seq":0}\r\n\r')
  feed.send('\n: 心跳\n\ndata: broken\n\ndata: {"seq":"2"}\n\ndata: {"seq":-1}\n\n')
  await tick()
  expect(socket.listenerCount('publication')).toBe(0)
  expect(request).toHaveBeenCalledOnce()
  const [url, init] = request.mock.calls[0]
  expect(url).toBe(session.server + '/api/realtime/events')
  expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
  const headers = new Headers(init?.headers)
  expect(headers.get('X-Expected-User')).toBe('alice')
  expect(headers.get('Accept')).toBe('text/event-stream')
  expect(headers.has('Authorization')).toBe(false)
  expect(status).toHaveBeenLastCalledWith('online')
  feed.send('data: {"se')
  feed.send('q":4}\r\n')
  await tick()
  expect(sync).toHaveBeenCalledOnce()
  const item = { seq: 8, kind: 'lightSpace', key: 'list' }
  sync.mockResolvedValueOnce(page(item))
  feed.send('\r\ndata:{"seq":\ndata:8}\n\ndata: {"seq":7}\n\n')
  await tick()
  feed.send('data: {"seq":8}\n\n: heartbeat\n\n')
  await tick(5000)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(change).toHaveBeenCalledExactlyOnceWith(new Set(['lightSpace']), new Map([['lightSpace', new Set(['list'])]]))
  expect(localStorage.getItem(storageKey)).toBe('8')
  stop()
  expect(init?.signal?.aborted).toBe(true)
  expect(feed.cancel).toHaveBeenCalledOnce()
})

test('SSE failures back off independently of fallback polling and reconcile after EOF and heartbeat timeout', async () => {
  const first = stream()
  const second = stream()
  const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response(null))
    .mockResolvedValueOnce(new Response('<html>proxy</html>'))
    .mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response)
  vi.stubGlobal('fetch', request)
  stop = follow(sync as Api, session, streaming, change, status)
  await tick(999)
  expect(request).toHaveBeenCalledOnce()
  await tick(2000)
  expect(request).toHaveBeenCalledTimes(2)
  await tick(4000)
  expect(request).toHaveBeenCalledTimes(3)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(status).toHaveBeenLastCalledWith('sync')
  first.send('data: {"seq":0}\n\n: heartbeat\n\n')
  await tick(121)
  expect(status).toHaveBeenLastCalledWith('online')
  expect(sync).toHaveBeenCalledTimes(3)
  first.close()
  await tick(999)
  expect(request).toHaveBeenCalledTimes(4)
  expect(status).toHaveBeenLastCalledWith('sync')
  second.send('data: {"seq":0}\n\n')
  await tick(121)
  expect(sync).toHaveBeenCalledTimes(5)
  expect(status).toHaveBeenLastCalledWith('online')
  await tick(30_000)
  second.send(': heartbeat\n\n')
  await tick(44_999)
  expect(second.cancel).not.toHaveBeenCalled()
  await tick(121)
  expect(second.cancel).toHaveBeenCalledOnce()
  expect(status).toHaveBeenLastCalledWith('sync')
  stop()
  await tick(60_000)
  expect(request).toHaveBeenCalledTimes(5)
})

test('a lagging last page keeps the hinted target and retries from the consumed cursor without another event', async () => {
  const feed = stream()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(feed.response))
  localStorage.setItem(storageKey, '4')
  sync.mockResolvedValueOnce(page({ seq: 6, kind: 'removed', key: 'past' }))
    .mockResolvedValueOnce(page({ seq: 9, kind: 'lightSpace', key: 'current' }))
  stop = follow(sync as Api, session, streaming, change, status, true)
  feed.send('data: {"seq":9}\n\n')
  await tick()
  expect(localStorage.getItem(storageKey)).toBe('6')
  visible(false)
  await tick(4120)
  expect(sync.mock.calls.map(([path]) => path)).toEqual(['/api/sync?after=4&compact=1', '/api/sync?after=6&compact=1'])
  expect(localStorage.getItem(storageKey)).toBe('9')
  expect(status).toHaveBeenLastCalledWith('online')
})

test('a host without streaming support uses foreground polling and skips the legacy socket', async () => {
  vi.stubGlobal('ReadableStream', undefined)
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  stop = follow(sync as Api, session, streaming, change, status)
  await tick(4300)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(status).toHaveBeenLastCalledWith('sync')
  expect(request).not.toHaveBeenCalled()
  expect(socket.listenerCount('publication')).toBe(0)
})

test('hidden Web and offline cancel streams, resume reconciles, a late 401 cannot sign out the next owner', async () => {
  const first = stream()
  const second = stream()
  let finish!: () => void
  const late = new Promise<Response>(resolve => { finish = () => resolve(Response.json({}, { status: 401 })) })
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response)
    .mockReturnValueOnce(late)
  vi.stubGlobal('fetch', request)
  stop = follow(sync as Api, session, streaming, change, status)
  first.send('data: {"seq":0}\n\n')
  await tick()
  visible(false)
  await tick(60_000)
  expect(first.cancel).toHaveBeenCalledOnce()
  expect(sync).toHaveBeenCalledOnce()
  visible(true)
  second.send('data: {"seq":0}\n\n')
  await tick()
  expect(sync).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('offline'))
  await tick(60_000)
  expect(second.cancel).toHaveBeenCalledOnce()
  expect(status).toHaveBeenLastCalledWith('offline')
  window.dispatchEvent(new Event('online'))
  expect(request).toHaveBeenCalledTimes(3)
  stop()
  finish()
  await tick(60_000)
  expect(request).toHaveBeenCalledTimes(3)
  expect(sync).toHaveBeenCalledTimes(2)
})

test('native SSE retries interrupted background pages from the committed cursor, then stays idle until revocation', async () => {
  const feed = stream()
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(feed.response).mockResolvedValueOnce(Response.json({}, { status: 401 }))
  vi.stubGlobal('fetch', request)
  const { host, expire } = await nativeSync(5, true)
  const first = { ...page({ seq: 6, kind: 'removed', key: 'room' }), more: true }
  const last = page({ seq: 8, kind: 'lightSpace', key: 'space' })
  host.syncPage.mockResolvedValueOnce({ status: 200, page: { cursor: 5, changes: [], more: false } })
    .mockResolvedValueOnce({ status: 200, page: first }).mockResolvedValueOnce({ status: 503 })
    .mockResolvedValueOnce({ status: 200, page: first }).mockResolvedValueOnce({ status: 200, page: last })
  feed.send('data: {"seq":5}\n\n')
  await tick()
  expect(request.mock.calls[0][0]).toBe(session.server + '/api/realtime/events')
  const headers = new Headers(request.mock.calls[0][1]?.headers)
  expect(headers.get('Authorization')).toBe('Bearer installed')
  expect(headers.get('X-Expected-User')).toBe('alice')
  visible(false)
  feed.send('data: {"seq":8}\n\n')
  await tick()
  expect(host.commitSync).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
  await tick(4120)
  expect(host.openSync).toHaveBeenCalledOnce()
  expect(host.syncPage.mock.calls.map(([args]) => args.after)).toEqual([5, 5, 6, 5, 6])
  expect(host.commitSync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expected: 5, cursor: 8, generation: 'current' }))
  expect(change).toHaveBeenCalledExactlyOnceWith(new Set(['removed', 'lightSpace']), expect.any(Map))
  await tick(31_000)
  expect(host.syncPage).toHaveBeenCalledTimes(5)
  feed.close()
  await tick(60_000)
  expect(expire).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledTimes(2)
  expect(sync).not.toHaveBeenCalled()
})

test('a Web SSE 401 revalidates with the signed-in API and invokes its expiry callback', async () => {
  const expire = vi.fn()
  const client = createClient(session.server, session.token, expire, session.user.id)
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}, { status: 401 }))
  vi.stubGlobal('fetch', request)
  stop = follow(client.api, session, streaming, change, status)
  await tick(60_000)
  expect(expire).toHaveBeenCalledOnce()
  expect(request.mock.calls.map(([url]) => url)).toEqual([session.server + '/api/realtime/events', session.server + '/api/sync?after=0&compact=1'])
})

test('stopping before legacy Centrifuge finishes loading does not attach listeners', async () => {
  stop = follow(sync as Api, session, info, change, status)
  stop()
  await vi.advanceTimersByTimeAsync(0)
  expect(socket.listenerCount('connected')).toBe(0)
  expect(socket.listenerCount('publication')).toBe(0)
})
