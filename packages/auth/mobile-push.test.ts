import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type AppEnv, UserError } from '../contracts/server.ts'
import { fixture } from '../messaging/tests/fixture.ts'
import { wakeupData } from '../../apps/server/mobile-push.ts'
import { mountMobilePush, type PushDelivery } from './mobile-push.ts'

let f: ReturnType<typeof fixture>
const token = 'test-device'.repeat(8)
const generation = randomUUID()
const send = vi.fn<PushDelivery>()

function setup() {
  const { alice, bob, db } = f
  db.exec("CREATE TABLE auth_session(id TEXT PRIMARY KEY, userId TEXT, expiresAt TEXT)")
  const expiresAt = new Date(Date.now() + 60_000)
  const login = db.prepare('INSERT INTO auth_session VALUES (?,?,?)')
  for (const user of [alice, bob]) login.run(user.id, user.id, expiresAt.toISOString())
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    const user = c.req.header('x-user') === 'bob' ? bob : alice
    c.set('user', user)
    c.set('authSession', { id: user.id, expiresAt })
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({}, 400)
    throw error
  })
  const push = mountMobilePush(app, db, { android: send })!
  async function register(user = 'bob', deviceToken = token) {
    const response = await app.request('/api/mobile/push', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user': user },
      body: JSON.stringify({ generation, token: deviceToken, locale: 'zh-CN', platform: 'android' }),
    })
    return response.status
  }
  const due = () => db.exec('UPDATE mobile_push_pending SET due=0')
  const pending = () => db.prepare('SELECT seq FROM mobile_push_pending').all()
  return { app, push, register, due, pending }
}

beforeEach(() => {
  f = fixture()
  send.mockReset().mockResolvedValue('sent')
})
afterEach(() => { f.chat.close(); f.db.close() })

test('push coalesces committed messages and only routes the opaque wakeup to a current unread recipient', async () => {
  const { push, register, due, pending } = setup()
  expect(await register('bob', 'broken')).toBe(400)
  expect(await register()).toBe(204)
  const roomId = f.chat.direct(f.alice, f.bob.id)
  const submit = (clientMessageId: string) => f.chat.send(f.alice, roomId, { clientMessageId, text: 'private message' })
  submit('1')
  submit('1')
  submit('2')
  expect(pending()).toEqual([{ seq: 2 }])
  due()
  await push.flush()
  expect(send).toHaveBeenCalledTimes(1)
  expect(wakeupData(send.mock.calls[0][0])).toEqual({ roomId, generation, seq: '2' })
  expect(pending()).toEqual([])
  submit('3')
  await f.request(f.bob, 'conversations/' + roomId + '/read', { seq: 3 })
  due()
  await push.flush()
  expect(send).toHaveBeenCalledTimes(1)
  submit('4')
  f.db.prepare('DELETE FROM auth_session WHERE id=?').run(f.bob.id)
  expect(pending()).toEqual([])
})

test('a stale delivery cannot remove a rotated token or ack a newer event', async () => {
  const { register, push, due, pending, app } = setup()
  const id = f.chat.direct(f.alice, f.bob.id)
  await register()
  const submit = (text: string) => f.chat.send(f.alice, id, { clientMessageId: text, text })
  submit('1')
  due()
  send.mockImplementationOnce(async () => {
    await register('bob', token + 'new')
    submit('2')
    return 'expired'
  })
  await push.flush()
  expect(pending()).toEqual([{ seq: 2 }])
  due()
  send.mockResolvedValueOnce('retry')
  await push.flush()
  expect(send.mock.calls[1][0].token).toBe(token + 'new')
  expect(pending()).toHaveLength(1)
  await app.request('/api/mobile/push', { method: 'DELETE', headers: { 'x-user': 'bob' } })
  expect(pending()).toHaveLength(0)
})

test('membership revocation and account changes cancel pending notifications', async () => {
  const { register, push, due, pending } = setup()
  const { id } = await f.create({ kind: 'group', memberIds: ['bob'] })
  await f.decide(f.bob, 'bob')
  await register()
  f.chat.send(f.alice, id, { text: 'before removal', clientMessageId: 'one' })
  expect(pending()).toHaveLength(1)
  await f.request(f.bob, 'conversations/' + id + '/leave', {})
  due()
  await push.flush()
  expect(send).not.toHaveBeenCalled()
  const direct = f.chat.direct(f.alice, f.bob.id)
  f.chat.send(f.alice, direct, { text: 'before switching', clientMessageId: 'two' })
  expect(pending()).toHaveLength(1)
  await register('alice')
  expect(pending()).toHaveLength(0)
})
