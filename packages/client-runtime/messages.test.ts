// @vitest-environment jsdom
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import type { Api, Message, User } from '../contracts/index.ts'
import { fixture } from '../messaging/tests/fixture.ts'
import { follow, HttpError } from './index.ts'
import { conversationHistory, forgetHistory, messageReader } from './messages.ts'

vi.mock('centrifuge', () => ({
  Centrifuge: class {
    on() {}
    connect() {}
    disconnect() {}
  },
}))

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
  f.chat.close()
  f.db.close()
})

function client(user: User) {
  const paths: string[] = []
  const bytes: number[] = []
  const api: Api = async (path, init) => {
    paths.push(path)
    const response = await f.app.request(path, { ...init, headers: { 'x-user': user.id } })
    if (!response.ok) throw new HttpError('denied', response.status)
    const body = await response.text()
    bytes.push(Buffer.byteLength(body))
    return JSON.parse(body)
  }
  function open(id: string) {
    const reader = messageReader(api, '/api/conversations/' + id + '/messages')
    return async () => {
      const rows = await reader.read(new AbortController().signal)
      reader.remember(rows)
      return rows
    }
  }
  return { api, open, paths, bytes }
}

function openHistory() {
  vi.useFakeTimers()
  const id = f.chat.main(f.alice)
  const api = vi.fn(client(f.alice).api)
  const publish = vi.fn()
  const history = conversationHistory(api as Api, id, false, publish)
  onTestFinished(history.close)
  const post = (text: string) => f.chat.post(id, { id: 'agent:alice', name: 'Vivian', kind: 'agent' }, text, text)
  return { id, api, history, publish, post }
}

test('a single conversation change survives a 503 after follow advances its cursor', async () => {
  const { id, history, api, publish, post } = openHistory()
  await history.refetch()
  const reply = post('only notification')
  api.mockRejectedValueOnce(new HttpError('unavailable', 503))
  const session = { server: 'https://example.test', serverId: 'server', user: f.alice, token: '' }
  const info = { id: 'server', name: 'local', version: 1, community: true, development: false, realtime: null, model: null }
  const sync = vi.fn<Api>()
    .mockResolvedValueOnce({ changes: [{ kind: 'conversation', key: id, seq: 1 }], cursor: 1, more: false })
    .mockResolvedValue({ changes: [], cursor: 1, more: false })
  const stop = follow(sync as Api, session, info, (_, keys) => {
    if (keys?.get('conversation')?.has(id)) void history.refetch()
  }, () => {})
  onTestFinished(stop)
  await vi.advanceTimersByTimeAsync(500)
  expect(api).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sync.mock.calls[1][0]).toContain('after=1')
  expect(api).toHaveBeenCalledTimes(3)
  expect(publish.mock.calls.at(-1)?.[0]).toEqual([reply])
})

test('one native read report clears unread after a 503 without another user action', async () => {
  const { id, history, api, post } = openHistory()
  const reply = post('read once')
  const unread = async () => (await f.rooms()).find(room => room.id === id)?.unread
  await history.refetch()
  const refresh = vi.fn()
  api.mockRejectedValueOnce(new HttpError('unavailable', 503))
  await history.read(reply.seq, refresh)
  expect(await unread()).toBe(1)
  expect(refresh).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await unread()).toBe(0)
  await history.read(reply.seq, refresh)
  expect(refresh).toHaveBeenCalledOnce()
  expect(api.mock.calls.slice(1).map(([path, init]) => [path, init?.body])).toEqual([
    ['/api/conversations/' + id + '/read', '{"seq":1}'],
    ['/api/conversations/' + id + '/read', '{"seq":1}'],
  ])
  expect(vi.getTimerCount()).toBe(0)
})

test('a lost read response produces a single read change even when the client retries', async () => {
  const { id, history, api, post } = openHistory()
  const reply = post('seen')
  await history.refetch()
  const notify = vi.spyOn(f.services, 'notify')
  const refresh = vi.fn()
  api.mockImplementationOnce(async (path, init) => {
    await client(f.alice).api(path, init)
    throw new HttpError('response lost', 0)
  })
  await history.read(reply.seq, refresh)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(refresh).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledExactlyOnceWith(f.alice.id, 'read', id)
})

test('a permanent rejection stops polling even with a previously streaming reply', async () => {
  const { history, api, post } = openHistory()
  const reply = post('waiting')
  api.mockResolvedValueOnce([{ ...reply, status: 'streaming' }])
  await history.refetch()
  api.mockRejectedValue(new HttpError('invalid request', 400))
  await history.read(reply.seq, vi.fn())
  await history.refetch()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})

test('read access lost during a refresh blocks late history and its full-page fallback', async () => {
  const { history, api, post, publish } = openHistory()
  post('first')
  post('second')
  const last = post('third')
  await history.refetch()
  let finish!: (rows: Message[]) => void
  const late = new Promise<Message[]>(resolve => { finish = resolve })
  const denied = new HttpError('removed', 403)
  api.mockReturnValueOnce(late).mockRejectedValueOnce(denied)
  const loading = history.refetch()
  await history.read(last.seq, vi.fn())
  finish([])
  await loading
  history.received(last)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(publish).toHaveBeenLastCalledWith(undefined, denied)
  expect(api).toHaveBeenCalledTimes(3)
  expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['removed', 'rejoined'])('offline read retries respect fresh membership when %s', async membership => {
  const { history, api, post, publish } = openHistory()
  const reply = post('before going offline')
  await history.refetch()
  const refresh = vi.fn()
  api.mockRejectedValueOnce(new HttpError('unavailable', 503))
  await history.read(reply.seq, refresh)
  window.dispatchEvent(new Event('offline'))
  await history.refetch()
  await vi.advanceTimersByTimeAsync(60_000)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
  const denied = new HttpError('removed', 404)
  if (membership === 'removed') api.mockRejectedValueOnce(denied)
  else api.mockResolvedValueOnce([])
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(60_000)
  if (membership === 'removed') expect(publish).toHaveBeenLastCalledWith(undefined, denied)
  else expect(publish).toHaveBeenLastCalledWith([], undefined, false)
  expect(api).toHaveBeenCalledTimes(3)
  expect(refresh).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('a slow read coalesces newer reports and retries only the highest position actually seen', async () => {
  const { id, history, api, post } = openHistory()
  for (const text of ['one', 'two', 'three', 'unseen']) post(text)
  await history.refetch()
  const refresh = vi.fn()
  api.mockRejectedValueOnce(new HttpError('timeout', 0))
  await Promise.all([1, 2, 3, 2, 3].map(seq => history.read(seq, refresh)))
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('offline'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api.mock.calls.filter(([path]) => path.endsWith('/read')).map(([, init]) => init?.body))
    .toEqual(['{"seq":1}', '{"seq":3}'])
  expect((await f.rooms()).find(room => room.id === id)?.unread).toBe(1)
  expect(refresh).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test('repeated outages back off, keep retrying at a bounded interval and stop on close', async () => {
  const { history, api, post } = openHistory()
  const reply = post('unread')
  await history.refetch()
  api.mockClear().mockRejectedValue(new HttpError('busy', 503))
  await history.refetch()
  await history.read(reply.seq, vi.fn())
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(12)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(api).toHaveBeenCalledTimes(14)
  history.close()
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(14)
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['close', 'revocation'])('a delayed read success cannot refresh another room after %s', async reason => {
  const { history, api, post, publish } = openHistory()
  const reply = post('old room')
  await history.refetch()
  const refresh = vi.fn()
  let finish!: () => void
  api.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  const reading = history.read(reply.seq, refresh)
  if (reason === 'close') history.close()
  else {
    api.mockRejectedValueOnce(new HttpError('gone', 410))
    await history.refetch()
    expect(publish.mock.calls.at(-1)?.[0]).toBeUndefined()
  }
  expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true)
  finish()
  await reading
  expect(refresh).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('streaming and queued turns reload from the earliest live reply through completion', async () => {
  const { chat, alice, controls } = f
  const id = chat.main(alice)
  f.hold()
  for (let i = 0; i < 100; i++) {
    chat.post(id, { id: 'alice', name: 'alice', kind: 'human' }, 'history '.repeat(20), String(i))
  }
  chat.send(alice, id, { text: 'question', clientMessageId: 'one' })
  chat.send(alice, id, { text: 'follow up', clientMessageId: 'two' })
  const { open, paths, bytes } = client(alice)
  const load = open(id)
  const initial = await load()
  expect(initial).toHaveLength(104)
  controls[0].partial('answer')
  const partial = await load()
  expect(paths[1]).toBe('/api/conversations/' + id + '/messages?after=100')
  expect(partial).toEqual(await f.messages(id))
  expect(bytes[1]).toBeLessThan(bytes[0] / 10)
  expect(partial[101]).toMatchObject({ id: initial[101].id, text: 'answer', status: 'streaming' })
  await f.request(alice, 'runs/' + initial[103].runId + '/stop', {})
  controls[0].finish('answer complete')
  await Promise.resolve()
  const complete = await load()
  expect(complete).toEqual(await f.messages(id))
  expect(complete.slice(-3).map(row => row.status)).toEqual(['sent', 'sent', 'stopped'])
  expect(await open(id)()).toEqual(complete)
  expect(paths.at(-1)).toBe('/api/conversations/' + id + '/messages?after=102')
  expect(f.calls).toHaveLength(1)
})

test('reopening a room always checks the current membership, including leave and rejoin while away', async () => {
  const { chat, alice, bob, create, decide, request } = f
  const { id } = await create({ kind: 'group', memberIds: ['bob'] })
  await decide(bob, 'bob')
  const room = 'conversations/' + id
  const send = (text: string) => chat.send(alice, id, { text, clientMessageId: text })
  send('first')
  send('second')
  send('third')
  const phone = client(bob)
  const desktop = client(bob)
  const original: Message[] = await phone.open(id)()
  expect(original).toHaveLength(3)
  expect(await desktop.open(id)()).toEqual(original)
  expect(desktop.paths[0]).toBe('/api/' + room + '/messages')
  await request(bob, room + '/leave', {})
  await expect(desktop.open(id)()).rejects.toMatchObject({ status: 403 })
  send('during absence')
  await request(alice, room + '/invite', { memberIds: ['bob'] })
  await decide(bob, 'bob')
  const visible = send('visible')
  expect(await phone.open(id)()).toEqual([visible])
  expect(phone.paths.slice(-2)).toEqual(['/api/' + room + '/messages?after=1', '/api/' + room + '/messages'])
  send('next')
  send('last')
  expect(await phone.open(id)()).toEqual(await f.messages(id, bob))
  forgetHistory(phone.api, id)
  await phone.open(id)()
  expect(phone.paths.at(-1)).toBe('/api/' + room + '/messages')
  expect(f.calls).toHaveLength(0)
})
