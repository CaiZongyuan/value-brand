import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { jsonPost } from '../contracts/index.ts'
import { testServer } from './testing.ts'

const invites = '/api/admin/member-invitations'
const claim = '/api/member-invitations/claim'
const verify = '/api/member-invitations/verify'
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
  initial.close()
  const other = await server()
  const second = await issue(other, (await other.login(adminEmail, site, owner.password)).headers)
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
  const restarted = await server(path)
  expect(restarted.auth.users()).toHaveLength(1)
  expect((await other.app.request(claim, jsonPost(first.signup))).status).toBe(410)
  expect((await other.app.request(claim, jsonPost({ ...first.signup, instanceId: other.instanceId }))).status).toBe(410)
  const { app } = restarted
  expect((await app.request(claim, jsonPost({ ...first.signup, password: '123qwe' }))).status).toBe(400)
  expect((await app.request(claim, jsonPost(first.signup))).status).toBe(200)
  const password = member.password + '2'
  expect((await other.app.request(claim, jsonPost({ ...second.signup, password }))).status).toBe(200)
  const user = await restarted.login(member.email, site, member.password)
  expect(user.user.role).toBe('user')
  expect(user.cookie).toMatch(/; Secure/i)
  expect((await other.login(member.email, site, password)).user.id).not.toBe(user.user.id)
  await expect(other.login(member.email, site, member.password)).rejects.toThrow('401')
  expect((await other.app.request('/api/me', { headers: user.headers })).status).toBe(401)
})
