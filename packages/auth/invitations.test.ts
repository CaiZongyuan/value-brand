import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { jsonPost } from '../contracts/index.ts'
import { testServer } from './testing.ts'

const invites = '/api/admin/member-invitations'
const claim = '/api/member-invitations/claim'
const verify = '/api/member-invitations/verify'
const policy = '/api/registration'
const settings = '/api/admin/registration'
const register = '/api/register'
const member = { name: '小柔', email: 'member@example.test', password: 'new-account-password' }
const adminEmail = 'admin@example.test'
const site = 'https://brand.example.test'

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function server(path?: string) {
  const instance = await testServer(path)
  onTestFinished(() => { if (instance.db.isOpen) instance.close() })
  return instance
}

function post(body: unknown, headers: Record<string, string>) {
  return { ...jsonPost(body), headers: { ...headers, 'content-type': 'application/json' } }
}

async function issue(server: Awaited<ReturnType<typeof testServer>>, headers: Record<string, string>) {
  const body = post({ requestId: randomUUID() }, headers)
  const response = await server.app.request(invites, body)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const item = await response.json()
  expect(item).toMatchObject({ instanceId: server.instanceId, status: 'active' })
  expect(await (await server.app.request(invites, body)).json()).toEqual(item)
  const input = { instanceId: server.instanceId, code: item.code }
  return { item, input, signup: { ...input, ...member, requestId: randomUUID() } }
}

test('默认仅限邀请，注册方式校验管理员、目标实例与版本，旧客户端仍收到数组', async () => {
  const { app, db, instanceId, login } = await server()
  const admin = await login(adminEmail)
  const user = await login()
  const initial = { instanceId, version: 0, mode: 'invite' }
  const open = { ...initial, mode: 'open' }
  const signup = { ...member, instanceId, requestId: randomUUID() }
  const result = await app.request(policy)
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect(await result.json()).toEqual({ ...initial, minPasswordLength: 6, maxPasswordLength: 128 })
  expect((await app.request(register, jsonPost(signup))).status).toBe(403)
  for (const [headers, status] of [
    [{}, 401], [user.headers, 403], [{ ...admin.headers, 'X-Expected-User': user.user.id }, 401],
  ] as const) {
    expect((await app.request(settings, post(open, headers))).status).toBe(status)
  }
  for (const change of [{ mode: 'public' }, { instanceId: 'other' }, { role: 'admin' }, { version: undefined }]) {
    expect((await app.request(settings, post({ ...open, ...change }, admin.headers))).status).toBe(400)
  }
  const updates = await Promise.all([open, open].map(body => app.request(settings, post(body, admin.headers))))
  expect(updates.map(res => res.status).sort()).toEqual([200, 409])
  const current = { ...open, version: 1 }
  expect(await updates.find(res => res.ok)!.json()).toEqual(current)
  expect(await (await app.request(invites, { headers: admin.headers })).json()).toEqual([])
  expect(await (await app.request(invites + '?registration=1', { headers: admin.headers })).json())
    .toEqual({ invitations: [], registration: current })
  db.prepare("UPDATE auth_user SET role = 'user' WHERE id = ?").run(admin.user.id)
  expect((await app.request(settings, post({ ...current, mode: 'invite' }, admin.headers))).status).toBe(403)
  expect(await (await app.request(policy)).json()).toMatchObject(current)
})

test('开放注册沿用密码策略，只创建普通账号与免费会员，按请求 ID 幂等且重启后仍生效', async () => {
  const dir = mkdtempDisposableSync(join(import.meta.dirname, 'registration-'))
  onTestFinished(() => dir.remove())
  const path = join(dir.path, 'test.sqlite')
  const initial = await server(path)
  const { headers } = await initial.login(adminEmail)
  const { instanceId } = initial
  const open = { instanceId, mode: 'open', version: 0 }
  expect((await initial.app.request(settings, post(open, headers))).status).toBe(200)
  initial.close()
  const { app, db, auth, login } = await server(path)
  const signup = { ...member, email: ' MEMBER@EXAMPLE.TEST ', instanceId, requestId: randomUUID() }
  for (const change of [{ password: 'short' }, { role: 'admin' }, { instanceId: 'other' }, { code: '' }]) {
    expect((await app.request(register, jsonPost({ ...signup, ...change }))).status).toBe(400)
  }
  expect((await app.request('/api/auth/sign-up/email', jsonPost(member))).status).toBe(404)
  const responses = await Promise.all([signup, signup].map(body => app.request(register, jsonPost(body))))
  for (const response of responses) {
    expect(await response.json()).toEqual({ success: true })
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(response.headers.get('cache-control')).toBe('no-store')
  }
  expect(auth.users()).toHaveLength(4)
  const { user } = await login(member.email, 'app://localhost', member.password)
  expect(user).toMatchObject({ name: member.name, email: member.email, role: 'user' })
  expect(db.prepare('SELECT userId, level, enrolled FROM membership_users').all())
    .toEqual([{ userId: user.id, level: 'free', enrolled: 1 }])
  expect(db.prepare('SELECT * FROM auth_registrations').all()).toEqual([{ requestId: signup.requestId, userId: user.id }])
  for (const change of [{ email: 'other@example.test' }, { name: 'other' }, { password: member.password + '2' }]) {
    expect((await app.request(register, jsonPost({ ...signup, ...change }))).status).toBe(409)
  }
  expect((await app.request(register, jsonPost({ ...signup, requestId: randomUUID() }))).status).toBe(422)
  const close = { instanceId, version: 1, mode: 'invite' }
  expect((await app.request(settings, post(close, headers))).status).toBe(200)
  expect((await app.request(register, jsonPost(signup))).status).toBe(200)
  expect((await app.request(register, jsonPost({ ...signup, requestId: randomUUID() }))).status).toBe(403)
})

test('密码散列期间关闭开放注册，拿到写锁后按最新方式拒绝创建账号', async () => {
  const { app, db, instanceId, login, auth } = await server()
  const { headers } = await login(adminEmail)
  expect((await app.request(settings, post({ instanceId, mode: 'open', version: 0 }, headers))).status).toBe(200)
  const exec = db.exec.bind(db)
  const lock = vi.spyOn(db, 'exec').mockImplementationOnce(sql => {
    exec("UPDATE auth_registration_settings SET mode = 'invite', version = version + 1")
    return exec(sql)
  })
  const signup = { ...member, instanceId, requestId: randomUUID() }
  expect((await app.request(register, jsonPost(signup))).status).toBe(403)
  expect(lock).toHaveBeenCalledWith('BEGIN IMMEDIATE')
  expect(db.isTransaction).toBe(false)
  expect(auth.users()).toHaveLength(3)
  expect(db.prepare('SELECT * FROM membership_users').all()).toEqual([])
})

test('会员写入失败回滚账号、凭据和邀请，开放注册与邀请并发争用同一邮箱只创建一次', async () => {
  const instance = await server()
  const { app, db, auth, instanceId, login } = instance
  const { headers } = await login(adminEmail)
  const { signup, input } = await issue(instance, headers)
  const direct = { ...member, instanceId, requestId: randomUUID() }
  expect((await app.request(settings, post({ instanceId, mode: 'open', version: 0 }, headers))).status).toBe(200)
  db.exec("CREATE TRIGGER fail_enroll BEFORE INSERT ON membership_users BEGIN SELECT RAISE(ABORT, 'fail_enroll'); END")
  await expect(app.request(claim, jsonPost(signup))).rejects.toThrow('fail_enroll')
  await expect(app.request(register, jsonPost(direct))).rejects.toThrow('fail_enroll')
  expect(auth.users()).toHaveLength(3)
  expect(db.prepare('SELECT COUNT(*) AS n FROM auth_account').get()?.n).toBe(3)
  expect(db.prepare('SELECT * FROM auth_registrations').all()).toEqual([])
  expect((await app.request(verify, jsonPost(input))).status).toBe(200)
  db.exec('DROP TRIGGER fail_enroll')
  const results = await Promise.all([app.request(register, jsonPost(direct)), app.request(claim, jsonPost(signup))])
  expect(results.map(res => res.status).sort()).toEqual([200, 422])
  expect((await app.request(verify, jsonPost(input))).status).toBe(results[1].ok ? 409 : 200)
  expect(db.prepare('SELECT COUNT(*) AS n FROM membership_users').get()?.n).toBe(1)
})

test('公开入口限制请求体、来源频率和并发，伪造转发头不能重置额度，限流结束后可重试', async () => {
  const { app, login, instanceId } = await server()
  const { headers } = await login(adminEmail)
  expect((await app.request(settings, post({ instanceId, mode: 'open', version: 0 }, headers))).status).toBe(200)
  const signup = { ...member, instanceId, requestId: randomUUID() }
  expect((await app.request(register, jsonPost({ ...signup, password: 'x'.repeat(5000) }))).status).toBe(413)
  vi.useFakeTimers({ toFake: ['Date'] })
  const remote = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } })
  const direct = remote('192.0.2.12')
  const proxy = remote('127.0.0.1')
  for (let i = 0; i < 12; i++) {
    const forged = post({}, { 'X-Forwarded-For': '192.0.2.' + i })
    expect((await app.request(verify, forged, direct)).status).toBe(400)
  }
  const limited = await app.request(register, post(signup, { 'X-Forwarded-For': '192.0.2.1, 192.0.2.12' }), proxy)
  expect(limited.status).toBe(429)
  expect(limited.headers.get('Retry-After')).toBe('60')
  expect((await app.request(verify, post({}, { 'X-Forwarded-For': '192.0.2.1' }), proxy)).status).toBe(400)
  vi.advanceTimersByTime(60_000)
  const results = await Promise.all(Array.from({ length: 5 }, () => app.request(register, jsonPost(signup), direct)))
  expect(results.map(response => response.status).sort()).toEqual([200, 200, 200, 200, 429])
  expect((await app.request(register, jsonPost(signup))).status).toBe(200)
})

test('管理接口校验当前角色、会话和预期账号，列表与数据库隐藏邀请码', async () => {
  const instance = await server()
  const { app, db, login } = instance
  const admin = await login(adminEmail)
  const user = await login()
  const { item, input } = await issue(instance, admin.headers)
  const revoke = invites + '/' + item.id + '/revoke'
  const list = await (await app.request(invites, { headers: admin.headers })).json()
  expect(list).toEqual([{ id: item.id, status: 'active', createdAt: item.createdAt, expiresAt: item.expiresAt }])
  expect(JSON.stringify(db.prepare('SELECT * FROM auth_member_invites').all())).not.toContain(item.code)
  for (const [headers, status] of [
    [{}, 401], [user.headers, 403], [{ ...admin.headers, 'X-Expected-User': user.user.id }, 401],
  ] as const) {
    expect((await app.request(invites, { headers })).status).toBe(status)
    expect((await app.request(invites, post({ requestId: randomUUID() }, headers))).status).toBe(status)
    expect((await app.request(revoke, post({}, headers))).status).toBe(status)
  }
  db.prepare("UPDATE auth_user SET role = 'user' WHERE id = ?").run(admin.user.id)
  expect((await app.request(revoke, post({}, admin.headers))).status).toBe(403)
  expect((await app.request(verify, jsonPost(input))).status).toBe(200)
})

test('到期和撤销以服务端时间为准，撤销可重试，伪造角色和直接注册均无效', async () => {
  const instance = await server()
  const { app, login, auth } = instance
  const { headers } = await login(adminEmail)
  const { item, signup, input } = await issue(instance, headers)
  expect((await app.request(claim, jsonPost({ ...signup, role: 'admin' }))).status).toBe(400)
  expect((await app.request(claim, jsonPost({ ...signup, code: undefined }))).status).toBe(400)
  expect((await app.request('/api/auth/sign-up/email', jsonPost(member))).status).toBe(404)
  const revoke = invites + '/' + item.id + '/revoke'
  for (let i = 0; i < 2; i++) {
    expect(await (await app.request(revoke, post({}, headers))).json()).toMatchObject({ status: 'revoked' })
  }
  expect((await app.request(verify, jsonPost(input))).status).toBe(410)
  expect((await app.request(claim, jsonPost(signup))).status).toBe(410)
  const next = await issue(instance, headers)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(next.item.expiresAt)
  expect((await app.request(claim, jsonPost(next.signup))).status).toBe(410)
  expect((await app.request(verify, jsonPost(next.input))).status).toBe(410)
  expect(await (await app.request(invites, { headers })).json()).toMatchObject([{ status: 'expired' }, { status: 'revoked' }])
  expect(auth.users()).toHaveLength(3)
})

test('不同账号并发领取只有一人成功，同一请求重试不会再次建号、签发会话或接受改动', async () => {
  const instance = await server()
  const { app, auth, db, login } = instance
  const { headers } = await login(adminEmail)
  const { item, signup } = await issue(instance, headers)
  const candidates = [signup, { ...signup, requestId: randomUUID(), email: 'second@example.test' }]
  const responses = await Promise.all(candidates.map(body => app.request(claim, jsonPost(body))))
  expect(responses.map(res => res.status).sort()).toEqual([200, 409])
  const winner = candidates[responses.findIndex(res => res.ok)]
  const retry = await app.request(claim, jsonPost(winner))
  expect(await retry.json()).toEqual({ success: true })
  expect(retry.headers.has('set-cookie')).toBe(false)
  for (const change of [{ requestId: randomUUID() }, { name: '冒名' }, { password: member.password + '2' }]) {
    expect((await app.request(claim, jsonPost({ ...winner, ...change }))).status).toBe(409)
  }
  expect(auth.users()).toHaveLength(4)
  expect(db.prepare('SELECT COUNT(*) AS n FROM auth_session').get()?.n).toBe(1)
  expect(db.prepare('SELECT userId, level, enrolled FROM membership_users').all())
    .toEqual([{ userId: auth.users().at(-1)!.id, level: 'free', enrolled: 1 }])
  expect((await app.request(invites + '/' + item.id + '/revoke', post({}, headers))).status).toBe(409)
  expect((await login(winner.email, 'app://localhost', winner.password)).user.role).toBe('user')
})

test('账号已存在或凭据写入失败时整个领取回滚', async () => {
  const instance = await server()
  const { app, auth, db, login } = instance
  const { headers } = await login(adminEmail)
  const { signup } = await issue(instance, headers)
  const duplicate = { ...signup, email: ' ADMIN@EXAMPLE.TEST ' }
  expect((await app.request(claim, jsonPost(duplicate))).status).toBe(422)
  db.exec('CREATE TRIGGER fail_link BEFORE INSERT ON auth_account BEGIN SELECT RAISE(IGNORE); END')
  expect((await app.request(claim, jsonPost(signup))).status).toBe(503)
  expect(auth.users()).toHaveLength(3)
  db.exec('DROP TRIGGER fail_link')
  expect((await app.request(claim, jsonPost(signup))).status).toBe(200)
  expect((await login(adminEmail)).user.role).toBe('admin')
})

test('生产独立初始化，重启后可入驻，同邮箱跨实例需各自的邀请与密码', async () => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('BETTER_AUTH_URL', site)
  vi.stubEnv('BETTER_AUTH_SECRET', randomBytes(32).toString('hex'))
  const dir = mkdtempDisposableSync(join(import.meta.dirname, 'production-'))
  onTestFinished(() => dir.remove())
  const file = join(dir.path, 'owner.json')
  const owner = { name: '部署方', email: adminEmail, role: 'admin', password: randomBytes(20).toString('hex') }
  writeFileSync(file, JSON.stringify([owner]))
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', file)
  const path = join(dir.path, 'production.sqlite')
  const initial = await server(path)
  const first = await issue(initial, (await initial.login(adminEmail, site, owner.password)).headers)
  initial.db.exec('DROP TABLE auth_registration_settings; DROP TABLE auth_registrations; DROP TABLE membership_users')
  initial.close()
  const other = await server()
  const second = await issue(other, (await other.login(adminEmail, site, owner.password)).headers)
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
  const restarted = await server(path)
  expect(restarted.auth.users()).toHaveLength(1)
  expect((await other.app.request(claim, jsonPost(first.signup))).status).toBe(410)
  expect((await other.app.request(claim, jsonPost({ ...first.signup, instanceId: other.instanceId }))).status).toBe(410)
  const { app } = restarted
  expect(await (await app.request(policy)).json()).toMatchObject({ mode: 'invite', minPasswordLength: 12 })
  expect((await app.request(claim, jsonPost({ ...first.signup, password: '123qwe' }))).status).toBe(400)
  expect((await app.request(claim, jsonPost(first.signup))).status).toBe(200)
  const password = member.password + '2'
  expect((await other.app.request(claim, jsonPost({ ...second.signup, password }))).status).toBe(200)
  const user = await restarted.login(member.email, site, member.password)
  expect(user.user.role).toBe('user')
  expect(restarted.db.prepare('SELECT userId FROM membership_users').all()).toEqual([{ userId: user.user.id }])
  expect(user.cookie).toMatch(/; Secure/i)
  expect((await other.login(member.email, site, password)).user.id).not.toBe(user.user.id)
  await expect(other.login(member.email, site, member.password)).rejects.toThrow('401')
  expect((await other.app.request('/api/me', { headers: user.headers })).status).toBe(401)
})
