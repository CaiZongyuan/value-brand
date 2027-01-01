import { getEventListeners, once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getRequestListener } from '@hono/node-server'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from './testing.ts'

const path = '/api/realtime/events'
const decoder = new TextDecoder()

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', undefined)
  vi.stubEnv('CENTRIFUGO_API_KEY', undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function open(file?: string) {
  const server = await testServer(file)
  onTestFinished(() => { if (server.db.isOpen) server.close() })
  return server
}

async function sharedDatabase() {
  const dir = mkdtempDisposableSync(join(import.meta.dirname, 'events-'))
  onTestFinished(() => dir.remove())
  const file = join(dir.path, 'instance.sqlite')
  const server = await open(file)
  server.db.exec('PRAGMA journal_mode=WAL')
  const writer = new DatabaseSync(file)
  onTestFinished(() => writer.close())
  return { ...server, writer }
}

function events(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/)
  expect(response.headers.get('cache-control')).toContain('no-store')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
  const reader = response.body!.getReader()
  return {
    async next(seq: number) {
      expect(decoder.decode((await reader.read()).value)).toBe('data: ' + JSON.stringify({ seq }) + '\n\n')
    },
    reader,
  }
}

test('HTTP SSE 按账号合并其他 SQLite 连接的已提交变更，按设备撤销，重连恢复并在关闭时结束', async () => {
  const { app, auth, db, login, notify, close, writer } = await sharedDatabase()
  const web = await login()
  const phone = await login()
  const other = await login('user2@example.test')
  const cookie = web.cookie.split(';')[0]
  const server = createServer(getRequestListener(app.fetch))
  server.listen(0, '127.0.0.1')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local address')
  const url = 'http://127.0.0.1:' + address.port + path
  const connect = async (headers: Record<string, string>) => events(await fetch(url, { headers }))
  auth.start()
  expect((await fetch(url)).status).toBe(401)
  expect((await fetch(url, { headers: { cookie, 'X-Expected-User': other.user.id } })).status).toBe(401)
  expect((await fetch(url, { headers: { cookie, authorization: 'Bearer invalid' } })).status).toBe(401)
  const first = await connect({ cookie })
  const second = await connect(phone.headers)
  const third = await connect({ cookie, ...other.headers })
  const fourth = await connect(web.headers)
  for (const stream of [first, second, third, fourth]) await stream.next(0)
  const insert = writer.prepare('INSERT INTO auth_changes VALUES (?, ?, ?, ?)')
  writer.exec('BEGIN')
  insert.run(web.user.id, 1, 'lightSpace', 'rolled-back')
  writer.exec('ROLLBACK')
  writer.exec('BEGIN')
  insert.run(web.user.id, 1, 'lightSpace', 'private')
  insert.run(web.user.id, 3, 'removed', 'private')
  writer.exec('COMMIT')
  for (const stream of [first, second, fourth]) await stream.next(3)
  expect((await app.request('/api/logout', { method: 'POST', headers: web.headers })).ok).toBe(true)
  expect((await first.reader.read()).done).toBe(true)
  expect((await fourth.reader.read()).done).toBe(true)
  expect((await fetch(url, { headers: web.headers })).status).toBe(401)
  notify(web.user.id, 'conversation', 'next')
  notify(other.user.id, 'conversation', 'separate')
  await second.next(4)
  await third.next(1)
  expect(db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])
  await second.reader.cancel()
  const resumed = await connect(phone.headers)
  await resumed.next(4)
  close()
  expect((await resumed.reader.read()).done).toBe(true)
  expect((await third.reader.read()).done).toBe(true)
}, 15_000)

test('Centrifugo 阻塞和退避不延迟另一连接提交的新序号，旧重试不重复唤醒，关闭中止外发', async () => {
  vi.stubEnv('CENTRIFUGO_API_KEY', 'isolated')
  const { app, auth, db, login, notify, writer } = await sharedDatabase()
  const { user, headers } = await login()
  const stream = events(await app.request(path, { headers }))
  await stream.next(0)
  let acknowledge!: () => void
  const first = new Promise<Response>(resolve => { acknowledge = () => resolve(Response.json({ result: {} })) })
  const publish = vi.fn<typeof fetch>().mockReturnValueOnce(first)
    .mockResolvedValueOnce(Response.json({ error: { code: 100 } }))
    .mockImplementation(() => new Promise(() => {}))
  vi.stubGlobal('fetch', publish)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  auth.start()
  notify(user.id, 'room', 'one')
  await vi.advanceTimersByTimeAsync(0)
  await stream.next(1)
  writer.exec('BEGIN')
  writer.prepare('INSERT INTO auth_changes VALUES (?, ?, ?, ?)').run(user.id, 2, 'room', 'two')
  await vi.advanceTimersByTimeAsync(250)
  writer.exec('COMMIT')
  await vi.advanceTimersByTimeAsync(250)
  await stream.next(2)
  expect(publish).toHaveBeenCalledOnce()
  acknowledge()
  await vi.advanceTimersByTimeAsync(250)
  expect(db.prepare('SELECT attempts FROM auth_outbox').get()).toEqual({ attempts: 1 })
  notify(user.id, 'room', 'three')
  await vi.advanceTimersByTimeAsync(250)
  await stream.next(3)
  expect(publish).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(250)
  expect(publish).toHaveBeenCalledTimes(3)
  auth.close()
  expect(publish.mock.calls[2][1]?.signal?.aborted).toBe(true)
  expect((await stream.reader.read()).done).toBe(true)
})

test('心跳、限流与会话过期共用调度器，取消和关闭释放监听与计时器', async () => {
  const { app, auth, db, login, notify } = await open()
  const { user, headers } = await login()
  const fresh = await login()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const request = new Request('http://localhost' + path, { headers })
  const cancelled = events(await app.request(request))
  await cancelled.next(0)
  await cancelled.reader.cancel()
  expect(getEventListeners(request.signal, 'abort')).toHaveLength(0)
  const stop = new AbortController()
  const aborted = events(await app.request(path, { headers, signal: stop.signal }))
  await aborted.next(0)
  stop.abort()
  expect((await aborted.reader.read()).done).toBe(true)
  const fast = events(await app.request(path, { headers }))
  const slow = events(await app.request(path, { headers }))
  await fast.next(0)
  auth.start()
  auth.start()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(decoder.decode((await fast.reader.read()).value)).toMatch(/^:.*\n\n$/)
  for (let seq = 1; seq <= 6; seq++) {
    notify(user.id, 'room', String(seq))
    await vi.advanceTimersByTimeAsync(250)
    await fast.next(seq)
  }
  let queued = 0
  while (!(await slow.reader.read()).done) queued++
  expect(queued).toBeLessThanOrEqual(4)
  const another = events(await app.request(path, { headers: fresh.headers }))
  await another.next(6)
  db.prepare('UPDATE auth_session SET expiresAt=? WHERE token=?').run(new Date(Date.now() + 500).toISOString(), fresh.token)
  await vi.advanceTimersByTimeAsync(500)
  expect((await another.reader.read()).done).toBe(true)
  db.exec('DELETE FROM auth_session')
  notify(user.id, 'room', 'after-revocation')
  await vi.advanceTimersByTimeAsync(250)
  expect((await fast.reader.read()).done).toBe(true)
  auth.close()
  expect(vi.getTimerCount()).toBe(0)
})

test('无本地 SSE 且未启用 Centrifugo 时降频轮询，并在有订阅时立即恢复 250ms 刷新', async () => {
  const { app, auth, db, login, notify } = await open()
  const { user, headers } = await login()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  auth.start()
  await vi.advanceTimersByTimeAsync(0)
  // After the initial sweep, an idle server without SSE or Centrifugo backs off to 60s.
  notify(user.id, 'room', 'idle-1')
  await vi.advanceTimersByTimeAsync(59_000)
  expect(db.prepare('SELECT seq FROM auth_outbox').all()).toEqual([{ seq: 1 }])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])

  // Subscribing immediately wakes the 250ms cadence without waiting for the 60s idle sweep.
  const stream = events(await app.request(path, { headers }))
  await stream.next(1)
  notify(user.id, 'room', 'active-2')
  await vi.advanceTimersByTimeAsync(250)
  await stream.next(2)
  expect(db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])

  // After the last stream disconnects, polling returns to 60s and still sweeps session revocations.
  await stream.reader.cancel()
  await vi.advanceTimersByTimeAsync(250)
  db.exec('DELETE FROM auth_session')
  expect(db.prepare("SELECT session_id FROM auth_outbox WHERE session_id <> ''").all()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])
  auth.close()
  expect(vi.getTimerCount()).toBe(0)
})
