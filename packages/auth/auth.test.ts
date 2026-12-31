import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { jwtVerify } from 'jose'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { jsonPost } from '../contracts/index.ts'
import { testServer } from './testing.ts'

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
  vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', randomBytes(32).toString('hex'))
  vi.stubEnv('CENTRIFUGO_API_KEY', undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function server(path?: string) {
  const instance = await testServer(path)
  onTestFinished(() => { if (instance.db.isOpen) instance.close() })
  return instance
}

function temporaryDirectory() {
  const dir = mkdtempDisposableSync(join(import.meta.dirname, 'test-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

test('a mismatched session cannot renew the replacement login or issue its cookie', async () => {
  const { app, db, login } = await server()
  const current = await login()
  const nearExpiry = new Date(Date.now() + 60_000).toISOString()
  db.prepare('UPDATE auth_session SET expiresAt=? WHERE token=?').run(nearExpiry, current.token)
  const expiration = () => db.prepare('SELECT expiresAt FROM auth_session WHERE token=?').get(current.token)?.expiresAt
  for (const credential of [{ cookie: current.cookie }, current.headers]) {
    const headers = { ...credential, 'X-Expected-User': 'previous-account' }
    const response = await app.request('/api/me', { headers })
    expect(response.status).toBe(401)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(expiration()).toBe(nearExpiry)
  }
  const headers = { cookie: current.cookie, 'X-Expected-User': current.user.id }
  const allowed = await app.request('/api/me', { headers })
  expect(allowed.status).toBe(200)
  expect(allowed.headers.getSetCookie()).toHaveLength(1)
  expect(expiration()).not.toBe(nearExpiry)
})

test('an old page cannot read the replacement login from Better Auth', async () => {
  const { app, login } = await server()
  const alice = await login()
  const bob = await login('user2@example.test')
  const path = '/api/auth/get-session'
  const headers = { cookie: bob.cookie, 'X-Expected-User': alice.user.id }
  const denied = await app.request(path, { headers })
  expect(denied.status).toBe(401)
  expect(denied.headers.getSetCookie()).toEqual([])
  expect(await denied.text()).not.toContain(bob.token)
  const mixed = await app.request(path, { headers: { ...headers, ...alice.headers } })
  expect(await mixed.json()).toMatchObject({ user: { id: alice.user.id } })
  const legacy = await app.request(path, { headers: { cookie: bob.cookie } })
  expect(await legacy.json()).toMatchObject({ user: { id: bob.user.id } })
})

test('开发账号按邮箱初始化，客户端不能注册、扮演其他人或授予管理权', async () => {
  const { app, auth, db, login } = await server()
  expect(auth.users().map(u => [u.name, u.role])).toEqual([
    ['安然', 'user'], ['小夏', 'user'], ['林顾问', 'admin'],
  ])
  expect(db.prepare('SELECT * FROM auth_session').all()).toEqual([])
  const user = await login()
  const admin = await login('admin@example.test', 'app://localhost')
  expect(user.user).toEqual(auth.users()[0])
  const headers = { ...user.headers, 'x-user-id': admin.user.id, 'x-role': 'admin' }
  expect(await (await app.request('/api/me?role=admin', { headers })).json()).toEqual(user.user)
  expect((await app.request('/api/admin', { headers })).status).toBe(403)
  expect((await app.request('/api/admin', { headers: admin.headers })).status).toBe(200)
  db.prepare("UPDATE auth_user SET role = 'user' WHERE id = ?").run(admin.user.id)
  expect((await app.request('/api/admin', { headers: admin.headers })).status).toBe(403)
  const body = jsonPost({ name: '冒名', email: 'new@example.test', password: '123qwe', role: 'admin' })
  expect((await app.request('/api/auth/sign-up/email', body)).status).toBe(404)
  expect((await app.request('/api/auth/update-user', { ...body, headers })).status).toBe(404)
  expect((await app.request('/api/login', body)).status).toBe(401)
  expect((await app.request('/api/login', jsonPost({ email: user.user.email, password: 'wrong' }))).status).toBe(401)
  expect((await app.request('/api/login', jsonPost({}))).status).toBe(400)
})

test('三端来源可登录，Cookie 与 Bearer 共用会话，退出只撤销当前设备', async () => {
  const { app, login } = await server()
  const web = await login('user1@example.test', 'http://127.0.0.1:4310')
  const android = await login('user1@example.test', 'https://localhost')
  const debug = await login('user2@example.test', 'http://localhost')
  await expect(login('user1@example.test', 'https://other.example.test')).rejects.toThrow('403')
  expect(web.cookie).toMatch(/HttpOnly/i)
  const cookie = web.cookie.split(';')[0]
  expect(await (await app.request('/api/me', { headers: { cookie } })).json()).toEqual(web.user)
  const mixed = { cookie, ...debug.headers }
  expect(await (await app.request('/api/me', { headers: mixed })).json()).toEqual(debug.user)
  for (const authorization of ['Bearer invalid', 'Bearer invalid.invalid', 'Basic invalid']) {
    expect((await app.request('/api/me', { headers: { cookie, authorization } })).status).toBe(401)
  }
  const logout = await app.request('/api/logout', { method: 'POST', headers: { cookie, origin: 'http://localhost:4310' } })
  expect(logout.status).toBe(200)
  expect(logout.headers.get('set-cookie')).toMatch(/Max-Age=0/i)
  for (const path of ['/api/me', '/api/sync', '/api/realtime/token']) {
    expect((await app.request(path)).status).toBe(401)
    expect((await app.request(path, { headers: web.headers })).status).toBe(401)
    expect((await app.request(path, { headers: { cookie } })).status).toBe(401)
    expect((await app.request(path, { headers: android.headers })).status).toBe(200)
  }
  expect((await app.request('/api/logout', { method: 'POST', headers: android.headers })).status).toBe(200)
  expect((await app.request('/api/me', { headers: android.headers })).status).toBe(401)
  expect((await app.request('/api/me', { headers: debug.headers })).status).toBe(200)
})

test.each(['/api/logout', '/api/auth/sign-out'])('%s 按预期账号退出，旧页面不能撤销新账号', async path => {
  const { app, login } = await server()
  const old = await login()
  const current = await login('user2@example.test')
  const cookie = current.cookie.split(';')[0]
  const mixed = { cookie, ...old.headers }
  const logout = (headers: Record<string, string>) => app.request(path, {
    method: 'POST', headers: { origin: 'http://localhost:4310', ...headers },
  })

  for (const headers of [
    { cookie, 'X-Expected-User': old.user.id },
    { ...mixed, 'X-Expected-User': current.user.id },
  ]) {
    const denied = await logout(headers)
    expect({
      status: denied.status,
      clearsCookie: denied.headers.has('set-cookie'),
      web: (await app.request('/api/me', { headers: { cookie } })).status,
      native: (await app.request('/api/me', { headers: old.headers })).status,
    }).toEqual({ status: 401, clearsCookie: false, web: 200, native: 200 })
    expect(await denied.json()).toEqual({ error: '当前账号已变更，请重新登录' })
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await logout({ ...mixed, 'X-Expected-User': old.user.id })
    expect(response.status).toBe(200)
    expect(response.headers.has('set-cookie')).toBe(false)
  }
  expect((await app.request('/api/me', { headers: old.headers })).status).toBe(401)
  expect(await (await app.request('/api/me', { headers: { cookie } })).json()).toEqual(current.user)
  const signedOut = await logout({ cookie, 'X-Expected-User': current.user.id })
  expect(signedOut.status).toBe(200)
  expect(signedOut.headers.get('set-cookie')).toMatch(/Max-Age=0/i)
  expect((await app.request('/api/me', { headers: current.headers })).status).toBe(401)
})

test('撤销未落库时提示重试，混用 Bearer 和 Cookie 的退出保留其他会话', async () => {
  vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', undefined)
  const { app, login, db } = await server()
  const web = await login()
  const native = await login('user2@example.test')
  const cookie = web.cookie.split(';')[0]
  const headers = { cookie, ...native.headers }
  expect((await app.request('/api/realtime/token', { headers })).status).toBe(503)
  expect((await app.request('/api/sync', { headers })).status).toBe(200)
  db.exec('CREATE TRIGGER simulate_failure BEFORE DELETE ON auth_session BEGIN SELECT RAISE(IGNORE); END')
  const failed = await app.request('/api/logout', { method: 'POST', headers })
  expect(failed.status).toBe(503)
  expect(failed.headers.has('set-cookie')).toBe(false)
  db.exec('DROP TRIGGER simulate_failure')
  const logout = await app.request('/api/auth/sign-out', { method: 'POST', headers })
  expect(logout.status).toBe(200)
  expect(logout.headers.has('set-cookie')).toBe(false)
  expect((await app.request('/api/me', { headers })).status).toBe(401)
  expect((await app.request('/api/me', { headers: { cookie } })).status).toBe(200)
})

test('登录凭据按实例隔离，连接令牌可以续签，过期会话失效', async () => {
  const a = await server()
  const b = await server()
  const { user, token, headers, cookie } = await a.login()
  expect(b.auth.users()[0].id).not.toBe(user.id)
  for (const credentials of [headers, { cookie: cookie.split(';')[0] }]) {
    expect((await b.app.request('/api/realtime/token', { headers: credentials })).status).toBe(401)
  }
  const issue = async () => {
    const res = await a.app.request('/api/realtime/token?user=other', { headers })
    expect(res.headers.get('cache-control')).toBe('no-store')
    const key = new TextEncoder().encode(process.env.CENTRIFUGO_TOKEN_SECRET)
    const { payload } = await jwtVerify((await res.json()).token, key, { algorithms: ['HS256'] })
    expect(payload.sub).toBe(user.id)
    expect(payload.exp! - payload.iat!).toBe(60)
    expect(JSON.stringify(payload)).not.toContain(token)
    expect(payload.channels).toBeUndefined()
    return payload
  }
  const first = await issue()
  const next = await issue()
  expect(first.jti).not.toBe(next.jti)
  expect(first.info).toEqual(next.info)
  a.db.prepare('UPDATE auth_session SET expiresAt = ?').run(new Date(Date.now() + 60_000).toISOString())
  const renewed = await a.app.request('/api/me', { headers: { cookie: cookie.split(';')[0] } })
  expect(renewed.headers.get('set-cookie')).toMatch(/Max-Age=604800/i)
  a.db.prepare('UPDATE auth_session SET expiresAt = ?').run(new Date(0).toISOString())
  expect((await a.app.request('/api/realtime/token', { headers })).status).toBe(401)
})

test('HTTP 200 中的发布错误会持久重试，旧回执不会覆盖新提交的变更', async () => {
  vi.stubEnv('CENTRIFUGO_API_URL', 'http://127.0.0.1:8000')
  vi.stubEnv('CENTRIFUGO_API_KEY', 'test-publisher')
  const path = join(temporaryDirectory(), 'auth.sqlite')
  const first = await server(path)
  const [{ id }] = first.auth.users()
  let acknowledge!: () => void
  const inFlight = new Promise<Response>(resolve => {
    acknowledge = () => resolve(Response.json({ result: {} }))
  })
  const publish = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: 100 } }))
    .mockReturnValueOnce(inFlight)
    .mockResolvedValueOnce(Response.json({ result: {} }))
  vi.stubGlobal('fetch', publish)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  first.auth.start()
  first.auth.start()
  first.db.exec('BEGIN')
  first.notify(id, 'message', 'private-1')
  first.notify(id, 'message', 'private-2')
  await vi.advanceTimersByTimeAsync(250)
  expect(publish).not.toHaveBeenCalled()
  first.db.exec('COMMIT')
  await vi.advanceTimersByTimeAsync(250)
  expect(publish).toHaveBeenCalledTimes(1)
  expect(first.db.prepare('SELECT attempts FROM auth_outbox').get()).toEqual({ attempts: 1 })
  first.close()

  const next = await server(path)
  next.auth.start()
  await vi.advanceTimersByTimeAsync(499)
  expect(publish).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(publish).toHaveBeenCalledTimes(2)
  next.notify(id, 'message', 'during-request')
  acknowledge()
  await vi.advanceTimersByTimeAsync(500)
  expect(publish).toHaveBeenCalledTimes(3)
  expect(publish.mock.calls.map(([url, init]) => {
    expect(String(url)).toBe('http://127.0.0.1:8000/api/publish')
    expect(new Headers(init?.headers).get('x-api-key')).toBe('test-publisher')
    return JSON.parse(String(init?.body))
  })).toEqual([2, 2, 3].map(seq => ({ channel: 'personal:#' + id, data: { seq } })))
  expect(next.db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])
})

test('默认无账号，生产需要部署方的管理员，账号和角色重启后保留', async () => {
  vi.stubEnv('NODE_ENV', 'test')
  const empty = await server()
  expect(empty.auth.users()).toHaveLength(0)
  vi.stubEnv('NODE_ENV', 'production')
  await expect(testServer()).rejects.toThrow('BETTER_AUTH_SECRET')
  vi.stubEnv('BETTER_AUTH_SECRET', randomBytes(32).toString('hex'))
  vi.stubEnv('BETTER_AUTH_URL', 'https://brand.example.test')
  await expect(testServer()).rejects.toThrow('AUTH_BOOTSTRAP_FILE')
  const dir = temporaryDirectory()
  const file = join(dir, 'bootstrap.json')
  const path = join(dir, 'auth.sqlite')
  const owner = { name: '部署方', email: 'owner@example.test', role: 'admin', password: randomBytes(24).toString('hex') }
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', file)
  writeFileSync(file, JSON.stringify([{ ...owner, password: '123qwe' }]))
  await expect(testServer(path)).rejects.toThrow('AUTH_BOOTSTRAP_FILE')
  writeFileSync(file, JSON.stringify([owner]))
  const first = await server(path)
  const { user, cookie } = await first.login(owner.email, 'https://brand.example.test', owner.password)
  expect(user.role).toBe('admin')
  expect(cookie).toMatch(/; Secure/i)
  first.close()
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
  const second = await server(path)
  expect(second.auth.users()).toEqual([user])
  expect((await second.app.request('/api/me', { headers: { cookie: cookie.split(';')[0] } })).status).toBe(200)
})

test('按需合并连续同步中的重复通知，保留撤权、其他房间和准确的分页游标', async () => {
  const host = await server()
  const { user, headers } = await host.login()
  const other = await host.login('user2@example.test')
  host.notify(other.user.id, 'conversation', 'private')
  host.notify(user.id, 'removed', 'group')
  for (let i = 0; i < 592; i++) host.notify(user.id, 'conversation', 'group')
  const pull = async (after: number) => (await host.app.request('/api/sync?compact=1&after=' + after, { headers })).json()
  expect(await pull(0)).toEqual({ changes: [
    { seq: 1, kind: 'removed', key: 'group' }, { seq: 593, kind: 'conversation', key: 'group' },
  ], cursor: 593, more: false })
  for (let i = 0; i < 2001; i++) host.notify(user.id, 'read', 'other')
  const page = await pull(593)
  expect(page.more).toBe(true)
  expect(page.changes).toEqual([{ seq: page.cursor, kind: 'read', key: 'other' }])
  expect(await pull(page.cursor)).toEqual({ changes: [{ seq: 2594, kind: 'read', key: 'other' }], cursor: 2594, more: false })
  for (let i = 0; i < 101; i++) host.notify(user.id, 'conversation', String(i))
  const rooms = await pull(2594)
  expect(rooms.changes).toHaveLength(100)
  expect(rooms.more).toBe(true)
  expect(await pull(rooms.cursor)).toMatchObject({ changes: [{ key: '100' }], more: false })
})

test('变更、游标、待发提示与业务一同回滚，按账号分页并在重启后补齐', async () => {
  const path = join(temporaryDirectory(), 'auth.sqlite')
  const first = await server(path)
  const { user, headers, cookie } = await first.login()
  const other = await first.login('user2@example.test')
  first.db.exec('BEGIN')
  first.notify(user.id, 'room', 'rolled-back')
  first.db.exec('ROLLBACK')
  expect(first.db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])
  first.db.exec('BEGIN')
  first.notify(other.user.id, 'room', 'private')
  for (let i = 1; i <= 101; i++) first.notify(user.id, 'room', String(i))
  first.db.exec('COMMIT')
  expect(first.db.prepare('SELECT seq FROM auth_outbox ORDER BY seq').all()).toEqual([{ seq: 1 }, { seq: 101 }])
  const page = await (await first.app.request('/api/sync?after=0&userId=' + other.user.id, { headers })).json()
  expect(page.changes).toHaveLength(100)
  expect(page.changes[0]).toEqual({ seq: 1, kind: 'room', key: '1' })
  expect(page).toMatchObject({ cursor: 100, more: true })
  first.db.exec("UPDATE auth_user SET role='user' WHERE role='admin'")
  first.close()
  const second = await server(path)
  expect(second.auth.users().map(u => u.role)).toEqual(['user', 'user', 'user'])
  const next = await second.app.request('/api/sync?after=100', { headers: { cookie: cookie.split(';')[0] } })
  expect(await next.json()).toEqual({ changes: [{ seq: 101, kind: 'room', key: '101' }], cursor: 101, more: false })
  const last = await second.app.request('/api/sync?after=101', { headers })
  expect(await last.json()).toEqual({ changes: [], cursor: 101, more: false })
  const isolated = await second.app.request('/api/sync', { headers: other.headers })
  expect(await isolated.json()).toEqual({ changes: [{ seq: 1, kind: 'room', key: 'private' }], cursor: 1, more: false })
  for (const invalid of ['-1', '1.5', '1e2', '9007199254740992']) {
    expect((await second.app.request('/api/sync?after=' + invalid, { headers })).status).toBe(400)
  }
  expect((await second.app.request('/api/sync?after=102', { headers })).status).toBe(409)
  second.close()
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('BETTER_AUTH_SECRET', randomBytes(32).toString('hex'))
  await expect(testServer(path)).rejects.toThrow('开发账号')
})
