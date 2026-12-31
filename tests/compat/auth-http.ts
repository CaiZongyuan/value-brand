// cargo build --locked -p value-brand-control && pnpm exec tsx tests/compat/auth-http.ts
import assert from 'node:assert/strict'
import { fork, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import type { User } from '../../packages/contracts/index.ts'
import { seed, sessions, type Sessions } from './fixture.ts'

Object.assign(process.env, {
  NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost', TRUSTED_ORIGINS: 'https://trusted.example.test',
  MODULES: 'community', MODEL_GATEWAY: 'mock', FILE_STORAGE: 'local', VALUE_BRAND_SPACE_WRITER: 'hono',
  VALUE_BRAND_PRODUCT: 'vivian', VALUE_BRAND_NEUTTS: '0',
})
for (const name of ['BETTER_AUTH_SECRET', 'AUTH_BOOTSTRAP_FILE', 'CENTRIFUGO_TOKEN_SECRET', 'CENTRIFUGO_API_KEY',
  'FIOLY_FCM_CREDENTIALS', 'FIOLY_APNS_CREDENTIALS', 'MCP_URL', 'APP_NAME']) delete process.env[name]
const binary = resolve(process.env.VALUE_BRAND_SPACE_BINARY || join('target', 'debug',
  process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'))
const address = '127.0.0.1:0'
const email = 'owner@example.test'
const production = { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://brand.example.test' }
type Fixture = { accounts: Sessions; id: string; secureCookie: string }

// Only this child imports Hono before the switch. Transfer credentials via IPC, never stdout or argv.
async function prepare(dir: string) {
  const { createApplication } = await import('../../apps/server/application.ts')
  const initial = await createApplication(dir, false)
  let accounts: Sessions
  let id: string
  try {
    accounts = await sessions(initial.app)
    const { db } = initial.services
    seed(db, accounts)
    id = String(db.prepare('SELECT id FROM instance').get()!.id)
    db.prepare('UPDATE auth_session SET expiresAt=? WHERE token=?')
      .run(new Date(Date.now() + 300_000).toISOString(), accounts.alice.authorization.slice(7))
  } finally {
    await initial.close()
  }
  const { testServer } = await import('../../packages/auth/testing.ts')
  const other = await testServer(join(dir, 'other.sqlite'))
  other.close()
  Object.assign(process.env, production, {
    BETTER_AUTH_SECRET: process.env.TEST_COOKIE_KEY, AUTH_BOOTSTRAP_FILE: join(dir, 'bootstrap.json'),
  })
  const secure = await testServer(join(dir, 'secure.sqlite'))
  try {
    const login = await secure.login(email, production.BETTER_AUTH_URL, process.env.TEST_ACCOUNT_PASSWORD!)
    process.send!({ accounts, id, secureCookie: login.cookie.split(';')[0] } satisfies Fixture)
  } finally {
    secure.close()
  }
}

async function serve<T>(path: string, env: NodeJS.ProcessEnv, exercise: (origin: string) => Promise<T>) {
  const child = spawn(binary, ['--serve', path, address], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  })
  const lines = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.on('data', data => { errors += data })
  const closed = once(child, 'close')
  try {
    const [ready] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
      closed.then(() => { throw new Error('Rust HTTP process exited before listening') }),
    ])
    const { address } = JSON.parse(ready)
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    return await exercise('http://' + address)
  } finally {
    child.kill()
    await closed
    assert.ok(!errors, 'unexpected Rust stderr')
  }
}

async function request(origin: string, path: string, headers: Record<string, string> = {}, body?: object, status = 200) {
  const res = await fetch(origin + path, {
    headers: { 'content-type': 'application/json', ...headers }, method: body ? 'POST' : 'GET',
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000), redirect: 'error',
  })
  assert.equal(res.status, status, path)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  return res
}

// Replay compare.ts cases with real HTTP credentials instead of trusted extensions.
async function checkReads(origin: string, accounts: Sessions) {
  const cases: {
    path: string; method?: string; headers?: Record<string, string>; cookie?: keyof Sessions; bearer?: keyof Sessions
    rawBody?: string; body?: unknown; expect: { status: number; body?: unknown }
  }[] = JSON.parse(readFileSync(join(import.meta.dirname, 'read.json'), 'utf8'), (_, value) =>
    typeof value === 'string' ? value.replace(/\{\{(alice|bob|admin)\}\}/g, (_, key: keyof Sessions) => accounts[key].user.id) : value)
  for (const sample of cases) {
    const headers = new Headers(sample.headers)
    if (sample.cookie) headers.set('cookie', accounts[sample.cookie].cookie)
    if (sample.bearer) headers.set('authorization', accounts[sample.bearer].authorization)
    const body = sample.rawBody ?? JSON.stringify(sample.body)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetch(origin + sample.path, { headers, method: sample.method, body,
      signal: AbortSignal.timeout(5000), redirect: 'error' })
    const text = await res.text()
    assert.partialDeepStrictEqual({ status: res.status, body: text ? JSON.parse(text) : null }, sample.expect, sample.path)
  }
  console.log('Axum HTTP matched ' + cases.length + ' read cases.')
}

async function exercise(dir: string) {
  const secret = randomBytes(40).toString('hex')
  const password = 'Ａ' + randomBytes(18).toString('hex')
  writeFileSync(join(dir, 'bootstrap.json'), JSON.stringify([{ name: 'Owner', email, password, role: 'admin' }]))
  const setup = fork(import.meta.filename, ['--prepare', dir], {
    execArgv: ['--import', 'tsx'], env: { ...process.env, TEST_COOKIE_KEY: secret, TEST_ACCOUNT_PASSWORD: password },
  })
  let fixture: Fixture | undefined
  setup.on('message', message => { fixture = message as Fixture })
  assert.equal((await once(setup, 'exit'))[0], 0)
  assert.ok(fixture)
  const { accounts, id, secureCookie } = fixture
  const { alice, bob, admin } = accounts
  const database = join(dir, 'app.sqlite')
  const secureEnv = { ...production, BETTER_AUTH_SECRET: secret }
  const demo = spawnSync(binary, ['--serve', database, address], {
    env: { ...process.env, ...secureEnv }, windowsHide: true, timeout: 5000,
  })
  assert.equal(demo.status, 1, 'production must refuse a development database')
  const web = { cookie: alice.cookie }
  const mixed = { ...web, authorization: bob.authorization }
  const fresh = await serve(database, {}, async origin => {
    assert.deepEqual(await (await request(origin, '/api/ready')).json(), { ok: true })
    const probe = new DatabaseSync(database)
    try {
      probe.prepare('UPDATE instance SET id=?').run('other-instance')
      assert.deepEqual(await (await request(origin, '/api/ready', {}, undefined, 503)).json(), { ok: false })
      assert.equal((await (await request(origin, '/api/health')).json()).ok, true)
      probe.prepare('UPDATE instance SET id=?').run(id)
      assert.deepEqual(await (await request(origin, '/api/ready')).json(), { ok: true })
    } finally { probe.close() }
    const info = await (await request(origin, '/api/server-info')).json()
    assert.partialDeepStrictEqual(info, { id, version: 1, protocolVersion: 1, community: true,
      development: true, name: 'Fioly', capabilities: { messageReceipt: true } })
    const preflight = await fetch(origin + '/api/sync', { method: 'OPTIONS', headers: {
      origin: 'https://localhost', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,x-expected-user',
    } })
    assert.ok(preflight.ok)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://localhost')
    const old = await request(origin, '/api/me', web)
    assert.deepEqual(await old.json(), alice.user)
    assert.ok(old.headers.getSetCookie()[0]?.includes('Max-Age=604800'))
    const renewed = old.headers.getSetCookie()[0].split(';')[0]
    await checkReads(origin, accounts)
    for (const authorization of ['Basic invalid', 'Bearer invalid.invalid']) {
      await request(origin, '/api/me', { ...web, authorization }, undefined, 401)
    }
    await request(origin, '/api/me', { cookie: alice.cookie + 'x' }, undefined, 401)
    await request(origin, '/api/me', { cookie: 'better-auth.session_token=' + alice.authorization.slice(7) }, undefined, 401)
    await request(origin, '/api/logout', { ...mixed, 'X-Expected-User': alice.user.id }, {}, 401)
    await request(origin, '/api/logout', { ...web, origin: 'https://other.example.test' }, {}, 403)
    const credentials = { email: ' USER1@example.test ', password: '123qwe', role: 'admin' }
    await request(origin, '/api/login', { origin: 'https://other.example.test' }, credentials, 403)
    await request(origin, '/api/login', {}, {}, 400)
    await request(origin, '/api/login', {}, { ...credentials, password: 'wrong' }, 401)
    const res = await request(origin, '/api/login', { origin: 'app://localhost' }, credentials)
    const { token, user } = await res.json() as { token: string; user: User }
    assert.deepEqual(user, alice.user)
    const cookie = res.headers.getSetCookie()[0].split(';')[0]
    assert.ok(res.headers.getSetCookie()[0].includes('HttpOnly'))
    const bearer = { authorization: 'Bearer ' + token }
    const signed = { authorization: 'Bearer ' + cookie.slice(cookie.indexOf('=') + 1) }
    assert.deepEqual(await (await request(origin, '/api/me', signed)).json(), alice.user)
    const db = new DatabaseSync(database)
    try {
      db.prepare("UPDATE auth_user SET role='user' WHERE id=?").run(admin.user.id)
      const downgraded = await request(origin, '/api/me', { cookie: admin.cookie })
      assert.equal((await downgraded.json()).role, 'user')
      const bobSession = db.prepare('SELECT id FROM auth_session WHERE token=?').get(bob.authorization.slice(7))!.id
      db.prepare("INSERT INTO device_registrations(id,userId,sessionId,name,platform,tools,lastSeen,presence) VALUES('phone', ?, ?, 'Phone','android','[]',0,'offline')")
        .run(bob.user.id, bobSession)
      db.exec('CREATE TRIGGER fail_delete BEFORE DELETE ON auth_session BEGIN SELECT RAISE(IGNORE); END')
      const failed = await request(origin, '/api/logout', mixed, {}, 503)
      assert.ok(!failed.headers.has('set-cookie'))
      db.exec('DROP TRIGGER fail_delete')
      const signedOut = await request(origin, '/api/auth/sign-out', mixed, {})
      assert.ok(!signedOut.headers.has('set-cookie'))
      assert.equal(db.prepare('SELECT 1 FROM device_registrations WHERE sessionId=?').get(bobSession), undefined)
      await request(origin, '/api/me', mixed, undefined, 401)
      await request(origin, '/api/me', web)
      db.prepare('UPDATE auth_session SET expiresAt=? WHERE token=?').run(new Date(0).toISOString(), admin.authorization.slice(7))
      await request(origin, '/api/me', { cookie: admin.cookie }, undefined, 401)
      db.prepare('UPDATE auth_session SET expiresAt=? WHERE token=?').run(new Date(Date.now() + 30_000).toISOString(), token)
      const refreshed = await request(origin, '/api/me', bearer)
      assert.ok(!refreshed.headers.has('set-cookie'))
      const stored = db.prepare('SELECT expiresAt FROM auth_session WHERE token=?').get(token)
      assert.ok(Date.parse(String(stored?.expiresAt)) > Date.now() + 6 * 86_400_000)
    } finally { db.close() }
    return { renewed, cookie, bearer }
  })
  await serve(join(dir, 'other.sqlite'), { VALUE_BRAND_PRODUCT: 'blank', MODULES: 'empty' }, async origin => {
    const other = await (await request(origin, '/api/server-info')).json()
    assert.notEqual(other.id, id)
    assert.partialDeepStrictEqual(other, { community: false, name: 'Value Brand' })
    for (const headers of [web, fresh.bearer, { cookie: fresh.cookie }]) await request(origin, '/api/me', headers, undefined, 401)
    const login = await request(origin, '/api/login', {}, { email: alice.user.email, password: '123qwe' })
    const { token } = await login.json()
    const roster = await request(origin, '/api/participants', { authorization: 'Bearer ' + token })
    const assistants = (await roster.json() as { kind: string; name: string }[]).filter(p => p.kind === 'agent')
    assert.ok(assistants.length && assistants.every(p => p.name === other.name))
  })
  await serve(database, {}, async origin => {
    await request(origin, '/api/me', fresh.bearer)
    await request(origin, '/api/me', { cookie: fresh.renewed })
    const extra = await request(origin, '/api/auth/sign-in/email', {}, { email: alice.user.email, password: '123qwe', rememberMe: false })
    assert.ok(!extra.headers.getSetCookie()[0].includes('Max-Age='))
    const cookie = extra.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const session = await request(origin, '/api/auth/get-session', { cookie })
    assert.ok(!session.headers.has('set-cookie'))
    assert.equal((await session.json()).user.id, alice.user.id)
    const logout = await request(origin, '/api/logout', { cookie, origin: 'http://localhost' }, {})
    assert.ok(logout.headers.getSetCookie()[0].includes('Max-Age=0'))
    await request(origin, '/api/me', { cookie }, undefined, 401)
    await request(origin, '/api/me', fresh.bearer)
  })
  const securePath = join(dir, 'secure.sqlite')
  const secure = await serve(securePath, secureEnv, async origin => {
    await request(origin, '/api/me', { cookie: secureCookie })
    const credentials = { email, password: password.normalize('NFKC') }
    const login = await request(origin, '/api/login', { origin: 'https://trusted.example.test' }, credentials)
    const cookie = login.headers.getSetCookie()[0]
    assert.ok(cookie.startsWith('__Secure-better-auth.session_token=') && cookie.includes('; Secure'))
    const { token, user } = await login.json()
    assert.equal(user.role, 'admin')
    for (const status of [401, 401, 429]) await request(origin, '/api/login', {}, { email, password: 'wrong' }, status)
    return { cookie: cookie.split(';')[0], authorization: 'Bearer ' + token }
  })

  // Stop Axum before restarting the old writer on each original file.
  const { createApplication } = await import('../../apps/server/application.ts')
  const back = await createApplication(dir, false)
  try {
    for (const headers of [{ cookie: fresh.cookie }, { cookie: fresh.renewed }, fresh.bearer]) {
      const response = await back.app.request('/api/me', { headers })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), alice.user)
    }
    assert.equal((await back.app.request('/api/me', { headers: mixed })).status, 401)
    assert.equal(back.services.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.deepEqual(back.services.db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { await back.close() }
  Object.assign(process.env, secureEnv)
  const { testServer } = await import('../../packages/auth/testing.ts')
  const restored = await testServer(securePath)
  try {
    const checks: HeadersInit[] = [{ cookie: secure.cookie }, { authorization: secure.authorization }]
    for (const headers of checks) {
      assert.equal((await restored.app.request('/api/me', { headers })).status, 200)
    }
  } finally { restored.close() }
  console.log('Hono process stopped → Axum HTTP → Hono: existing credentials, renewal, revocation, isolation, sync and receipts passed.')
}

if (process.argv[2] === '--prepare') await prepare(process.argv[3])
else {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-auth-'))
  try { await exercise(dir.path) } finally { dir.remove() }
}
