// Build value-brand-control first, then run pnpm exec tsx tests/compat/registration.ts.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import type { MemberInvitation } from '../../packages/auth/invitations.ts'
import { testServer } from '../../packages/auth/testing.ts'

const binary = resolve(process.env.VALUE_BRAND_SPACE_BINARY || join('target', 'debug',
  process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'))
const invites = '/api/admin/member-invitations'
const settings = '/api/admin/registration'
const policy = '/api/registration'
const register = '/api/register'
const verify = '/api/member-invitations/verify'
const claim = '/api/member-invitations/claim'
const password = 'Ａ' + randomBytes(12).toString('hex')
const owner = 'admin@example.test'
const creation = () => ({ requestId: randomUUID().toUpperCase() })
const signup = (instanceId: string, email: string) => ({ ...creation(), instanceId, email, password, name: ' 玉兰 ' })
const revoke = (id: string) => invites + '/' + id + '/revoke'
const proxy = (address: string) => ({ 'X-Forwarded-For': '192.0.2.88, ' + address })
type Headers = Record<string, string>
type Issued = MemberInvitation & { code: string; instanceId: string }

function client(send: (path: string, init: RequestInit) => Response | Promise<Response>) {
  return async (path: string, body?: object, headers: Headers = {}, status: number | number[] = 200) => {
    const response = await send(path, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(60_000),
    })
    if (Array.isArray(status)) assert.ok(status.includes(response.status), path + ' returned ' + response.status)
    else assert.equal(response.status, status, path)
    if (response.ok) assert.equal(response.headers.get('cache-control'), 'no-store')
    if (path === claim || path === register) {
      assert.equal(response.headers.has('set-cookie'), false)
      if (response.ok) assert.deepEqual(await response.clone().json(), { success: true })
    }
    return response
  }
}

type Client = ReturnType<typeof client>

async function serve<T>(file: string, run: (api: Client) => Promise<T>) {
  const child = spawn(binary, ['--serve', file, '127.0.0.1:0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  try {
    const [ready] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
      closed.then(() => { throw new Error('Axum stopped before listening') }),
    ])
    const { address } = JSON.parse(ready)
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    return await run(client((path, init) => fetch('http://' + address + path, init)))
  } finally {
    child.kill()
    await closed
    assert.equal(stderr, '')
  }
}

async function prepare(file: string) {
  const server = await testServer(file)
  try {
    const { app, instanceId } = server
    const api = client((path, init) => app.request(path, init))
    const admin = await server.login(owner)
    const user = await server.login()
    const headers = admin.headers
    const request = creation()
    const invitation: Issued = await (await api(invites, request, headers)).json()
    const claimed: Issued = await (await api(invites, creation(), headers)).json()
    const oldClaim = { ...signup(instanceId, 'old-claim@example.test'), code: claimed.code }
    await api(claim, oldClaim)
    await api(settings, { instanceId, version: 0, mode: 'open' }, headers)
    const oldSignup = signup(instanceId, 'old-open@example.test')
    await api(register, oldSignup)
    await api(settings, { instanceId, version: 1, mode: 'invite' }, headers)
    return { instanceId, user, admin, request, invitation, oldClaim, oldSignup }
  } finally { server.close() }
}

async function checkLimits(api: Client) {
  const headers = proxy('192.0.2.3')
  await api(register, { name: 'x'.repeat(4096) }, headers, 413)
  for (let i = 0; i < 12; i++) {
    await api(verify, {}, { 'X-Forwarded-For': '192.0.2.' + i + ', 192.0.2.3' }, 400)
  }
  for (const path of [register, claim]) {
    const denied = await api(path, {}, headers, 429)
    assert.match(denied.headers.get('retry-after')!, /^(?:[1-9]|[1-5][0-9]|60)$/)
    assert.equal(denied.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await denied.json(), { error: '服务暂时无法完成请求，请稍后重试' })
  }
  await api(verify, {}, proxy('192.0.2.4'), 400)
}

async function exercise(file: string) {
  const { instanceId, user, admin, request, invitation, oldClaim, oldSignup } = await prepare(file)
  const web = { cookie: admin.cookie.split(';')[0] }
  const adminHeaders = admin.headers
  const open = { instanceId, mode: 'open', version: 2 }
  const code = { instanceId, code: invitation.code }
  const fresh = signup(instanceId, ' NEW+MEMBER@EXAMPLE.TEST ')
  const issue = creation()
  const result = await serve(file, async api => {
    await checkLimits(api)
    assert.deepEqual(await (await api(policy)).json(), {
      instanceId, version: 2, mode: 'invite', minPasswordLength: 6, maxPasswordLength: 128,
    })
    for (const [headers, status] of [
      [{}, 401], [user.headers, 403], [{ ...web, 'X-Expected-User': user.user.id }, 401],
    ] as const) {
      await api(settings, open, headers, status)
      await api(invites, undefined, headers, status)
      await api(invites, request, headers, status)
      await api(revoke(invitation.id), {}, headers, status)
    }
    for (const change of [{ mode: 'public' }, { version: 0.5 }, { role: 'admin' }, { instanceId: 'other' }]) {
      await api(settings, { ...open, ...change }, web, 400)
    }
    await api(settings, { ...open, x: 'x'.repeat(4096) }, web, 413)
    await api(invites, [request.requestId], web, 400)
    await api(invites, { requestId: 'bad' }, web, 400)
    await api('/api/auth/sign-up/email', fresh, {}, 404)
    const prior = await (await api(invites, request, web)).json()
    assert.deepEqual(prior, invitation)
    const list = await (await api(invites, undefined, adminHeaders)).json() as MemberInvitation[]
    assert.deepEqual(list.map(item => item.status), ['claimed', 'active'])
    assert.deepEqual(Object.keys(list[0]).sort(), ['createdAt', 'expiresAt', 'id', 'status'])
    assert.deepEqual(await (await api(invites + '?registration=1', undefined, web)).json(), {
      invitations: list, registration: { ...open, mode: 'invite' },
    })
    await api(register, fresh, {}, 403)
    await api(register, oldSignup)
    await api(register, { ...oldSignup, password: password + 'x' }, {}, 409)
    await api(claim, oldClaim)
    await api(claim, { ...oldClaim, ...creation() }, {}, 409)
    await api(verify, { ...code, instanceId: 'other' }, {}, 410)
    await api(claim, { ...fresh, ...code, role: 'admin' }, {}, 400)
    assert.deepEqual(await (await api(verify, code)).json(), {
      expiresAt: invitation.expiresAt, minPasswordLength: 6, maxPasswordLength: 128,
    })
    const updates = await Promise.all([web, adminHeaders].map(headers => api(settings, open, headers, [200, 409])))
    assert.deepEqual(updates.map(r => r.status).sort(), [200, 409])
    assert.deepEqual(await updates.find(r => r.ok)!.json(), { ...open, version: 3 })

    const fromPhone = proxy('192.0.2.5')
    for (const invalid of [{ name: '🌻'.repeat(41) }, { email: 'x..y@example.test' }, { password: 'short' },
      { role: 'admin' }, { code: null }, { instanceId: 'other' }]) {
      await api(register, { ...fresh, ...invalid }, fromPhone, 400)
    }
    const candidates = ['one', 'two'].map(name => ({ ...signup(instanceId, name + '@example.test'), ...code }))
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TRIGGER fail_link BEFORE INSERT ON auth_account BEGIN SELECT RAISE(IGNORE); END')
      await api(claim, candidates[0], fromPhone, 503)
      db.exec('DROP TRIGGER fail_link')
      db.exec("CREATE TRIGGER fail_enroll BEFORE INSERT ON membership_users BEGIN SELECT RAISE(ABORT,'fail_enroll'); END")
      await api(register, fresh, fromPhone, 500)
      await api(claim, candidates[0], fromPhone, 500)
      db.exec('DROP TRIGGER fail_enroll')
      for (const [table, count] of Object.entries({ auth_user: 5, auth_account: 5, auth_registrations: 1, membership_users: 2 })) {
        assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, count)
      }
      await api(verify, code, fromPhone)
      await Promise.all([1, 2].map(() => api(register, fresh, fromPhone)))
      const another = proxy('192.0.2.6')
      await api(claim, { ...fresh, ...code }, another, 422)
      const claims = await Promise.all(candidates.map(body => api(claim, body, another, [200, 409])))
      assert.deepEqual(claims.map(r => r.status).sort(), [200, 409])
      const winner = candidates[claims.findIndex(r => r.ok)]
      await api(claim, winner, another)
      await api(claim, { ...winner, password: password + 'x' }, another, 409)
      await api(verify, code, another, 409)
      await api(revoke(invitation.id), {}, web, 409)
      await api(invites, request, web, 410)
      assert.equal(db.prepare('SELECT count(*) AS n FROM auth_session').get()!.n, 2)
      const created: Issued = await (await api(invites, issue, web)).json()
      assert.equal(created.expiresAt - created.createdAt, 86_400_000)
      assert.equal(JSON.stringify(db.prepare('SELECT * FROM auth_member_invites').all()).includes(created.code), false)
      const revoked: Issued = await (await api(invites, creation(), web)).json()
      for (let i = 0; i < 2; i++) assert.equal((await (await api(revoke(revoked.id), {}, web)).json()).status, 'revoked')
      await api(revoke('missing'), {}, web, 404)
      await api(verify, { instanceId, code: revoked.code }, another, 410)
      const expired: Issued = await (await api(invites, creation(), web)).json()
      db.prepare('UPDATE auth_member_invites SET expiresAt=? WHERE id=?').run(Date.now(), expired.id)
      await api(claim, { ...fresh, code: expired.code }, another, 410)
      await api(revoke(expired.id), {}, web, 409)
      await api(settings, { instanceId, version: 3, mode: 'invite' }, web)
      const login = await (await api('/api/login', { email: fresh.email, password: password.normalize('NFKC') })).json()
      assert.partialDeepStrictEqual(login.user, { name: '玉兰', role: 'user', email: 'new+member@example.test' })
      db.prepare("UPDATE auth_user SET role='user' WHERE id=?").run(admin.user.id)
      await api(revoke(created.id), {}, web, 403)
      db.prepare("UPDATE auth_user SET role='admin' WHERE id=?").run(admin.user.id)
      return { created, winner, token: login.token }
    } finally { db.close() }
  })

  await serve(file, async api => {
    await api(register, fresh)
    await api(claim, result.winner)
    await api(register, { ...fresh, ...creation() }, {}, 403)
    assert.deepEqual(await (await api(invites, issue, web)).json(), result.created)
  })
  const restored = await testServer(file)
  try {
    const api = client((path, init) => restored.app.request(path, init))
    await api(register, fresh)
    await api(claim, result.winner)
    assert.deepEqual(await (await api(invites, issue, web)).json(), result.created)
    await api('/api/me', undefined, { authorization: 'Bearer ' + result.token })
    for (const entry of [fresh, result.winner]) {
      const login = await restored.login(entry.email.trim().toLowerCase(), 'app://localhost', password.normalize('NFKC'))
      assert.equal(login.user.role, 'user')
      const member = restored.db.prepare('SELECT * FROM membership_users WHERE userId=?').get(login.user.id)
      assert.deepEqual({ ...member }, { userId: login.user.id, enrolled: 1, level: 'free', version: 0, expiresAt: null, pending: null })
    }
    assert.equal(restored.db.prepare('SELECT count(*) AS n FROM membership_users').get()!.n, 4)
    assert.equal(restored.db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
    assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { restored.close() }
}

async function production(dir: string) {
  const file = join(dir, 'secure.sqlite')
  const origin = 'https://brand.example.test'
  const bootstrap = join(dir, 'bootstrap.json')
  writeFileSync(bootstrap, JSON.stringify([{ email: owner, name: 'Owner', password, role: 'admin' }]))
  Object.assign(process.env, { NODE_ENV: 'production', BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), AUTH_BOOTSTRAP_FILE: bootstrap })
  const initial = await testServer(file)
  const { instanceId } = initial
  const request = creation()
  const prepare = async () => {
    const { headers } = await initial.login(owner, origin, password)
    const api = client((path, init) => initial.app.request(path, init))
    const item: Issued = await (await api(invites, request, headers)).json()
    return { headers, item }
  }
  const { headers, item } = await prepare().finally(() => initial.close())
  delete process.env.AUTH_BOOTSTRAP_FILE
  await serve(file, async api => {
    assert.deepEqual(await (await api(invites, request, headers)).json(), item)
    assert.deepEqual(await (await api(policy)).json(), { instanceId, mode: 'invite', version: 0, minPasswordLength: 12, maxPasswordLength: 128 })
    const body = { ...signup(instanceId, 'secure@example.test'), code: item.code }
    await api(claim, { ...body, password: '123qwe' }, {}, 400)
    await api(claim, body)
  })
}

Object.assign(process.env, { NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost', VALUE_BRAND_PRODUCT: 'blank' })
for (const key of ['BETTER_AUTH_SECRET', 'AUTH_BOOTSTRAP_FILE', 'TRUSTED_ORIGINS', 'CENTRIFUGO_TOKEN_SECRET', 'CENTRIFUGO_API_KEY']) {
  delete process.env[key]
}
const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-registration-'))
try {
  await exercise(join(dir.path, 'app.sqlite'))
  await production(dir.path)
  console.log('Hono → Axum → restart → Hono registration, invitation, credential and membership compatibility passed.')
} finally { dir.remove() }
