import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { enroll, membershipPolicy } from '../../membership/store.ts'
import { fixture } from '../../messaging/tests/fixture.ts'
import { createAccounts } from '../../model-gateway/accounts.ts'
import { meter } from '../../model-gateway/meter.ts'
import { openNewApi } from '../index.ts'

const subject = { kind: 'user' as const, id: 'alice' }
const policy = { enabled: true, operationId: 'grant', allowedModels: ['m'], quotaDelta: 30 }
const origin = 'https://gateway.test'
const encryptionKey = randomBytes(32).toString('hex')
const key = 'k'.repeat(48)
let db: DatabaseSync

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  vi.stubEnv('MODEL_GATEWAY', 'new-api')
  vi.stubEnv('NEW_API_ADMIN_TOKEN', 'admin-secret')
  vi.stubEnv('NEW_API_URL', origin)
  vi.stubEnv('NEW_API_MIN_QUOTA', undefined)
  vi.stubEnv('NEW_API_ENCRYPTION_KEY', encryptionKey)
  vi.stubEnv('NEW_API_PREVIOUS_ENCRYPTION_KEY', undefined)
})
afterEach(() => {
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// Faults occur after the remote side effect. Any second write shows up in the counters.
function remote(prefix = '') {
  const user = { username: '', id: 41, status: 1, role: 1, quota: 0 }
  const state = { users: 0, tokens: 0, grants: 0, fault: '', password: '', user }
  let token: object | undefined
  const success = (data?: unknown) => Response.json({ success: true, data })
  const network = vi.fn(async (url: string, options: RequestInit) => {
    if (!url.startsWith(origin + prefix + '/api/')) throw new Error('unexpected management endpoint')
    const path = new URL(url).pathname.slice(prefix.length)
    const body = JSON.parse(String(options.body ?? '{}'))
    const auth = new Headers(options.headers).get('authorization')
    const session = path.startsWith('/api/token/') || path === '/api/log/self'
    const expected = ['/api/user/login', '/api/status'].includes(path) ? null : session ? 'Bearer private-session' : 'Bearer admin-secret'
    if (auth !== expected || options.redirect !== 'error') throw new Error('unexpected authentication')
    switch (options.method + ' ' + path) {
      case 'GET /api/status': return success({ quota_per_unit: 500000 })
      case 'GET /api/user/search': return success({ total: state.users })
      case 'POST /api/user/':
        state.users++
        user.username = body.username
        state.password = body.password
        break
      case 'POST /api/user/login':
        if (state.password !== body.password || body.username !== user.username) throw new Error('invalid login')
        return success({ access_token: 'private-session', user })
      case 'GET /api/user/41':
        if (state.fault === 'read') return Response.json({ success: false, message: 'secret echo: ' + key })
        return success(user)
      case 'GET /api/token/': return success({ total: token ? 1 : 0, items: token ? [token] : [] })
      case 'POST /api/token/':
        state.tokens++
        token = { ...body, id: 77, user_id: user.id, status: 1 }
        break
      case 'PUT /api/token/':
        token = { ...token, ...body }
        break
      case 'POST /api/token/77/key': return success({ key })
      case 'DELETE /api/token/77': token = undefined; break
      case 'GET /api/log/self': {
        const request_id = new URL(url).searchParams.get('request_id')
        const op = { action: 'user.quota_add', params: { target_user_id: user.id, quota: 30 } }
        return success({ total: 1, items: [{ request_id, user_id: user.id, type: 1, other: JSON.stringify({ op }) }] })
      }
      case 'POST /api/user/manage':
        if (state.fault === 'busy') return new Response('sensitive', { status: 429 })
        state.grants++
        user.quota += body.mode === 'subtract' ? -body.value : body.value
        if (state.fault === 'body') return new Response('', { headers: { 'X-Oneapi-Request-Id': '1'.repeat(39) } })
        break
      default: throw new Error('unexpected route')
    }
    if (state.fault === path) throw new Error('private-session ' + key)
    return success()
  })
  vi.stubGlobal('fetch', network)
  return { state, network }
}

function membership() {
  vi.stubEnv('MODEL_ID', 'm')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([
    { id: 'm', cost: { input: 1, output: 2, cacheWrite: 4, quotaPerUnit: 500000 } },
    { id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.001, quotaPerUnit: 500000 } }, { id: 'missing' },
  ]))
  const member = { ...subject, role: 'user' as const, email: 'member@example.test', name: 'Member' }
  const accounts = createAccounts({ db, users: () => [member], community: false, notify() {} }, undefined, openNewApi)
  enroll(db, subject.id)
  const policy = membershipPolicy(db, ['m', 'flat', 'missing'])
  policy.plans[0].dailyTokens = 100
  Object.assign(policy.plans[1], { dailyTokens: null, dailyBudgetMicros: 5000, allowedModels: ['m', 'flat'] })
  db.prepare('INSERT OR REPLACE INTO membership_policy VALUES (1,?)').run(JSON.stringify(policy))
  function upgrade() {
    db.prepare("UPDATE membership_users SET level='vip',expiresAt=? WHERE userId=?").run(Date.now() + 1000, subject.id)
  }
  const usage = meter(db, accounts, 'daily', member)
  async function attempt(turn: string, id = 'm') {
    const model = accounts.catalog().models.find(item => item.id === id)!
    const reserved = usage.reserve(id, turn, 10, 25, 1)
    try {
      await accounts.credentials(member, model, reserved.funding)
      return reserved
    } catch (error) {
      usage.reject(reserved.id)
      throw error
    }
  }
  return { attempt, usage, upgrade, accounts }
}

it('funds just the remaining allowance once, respects manual balances and resynchronizes on upgrade and expiry', async () => {
  const now = Date.parse('2026-12-30T15:00:00Z')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const { state, network } = remote()
  const { attempt, usage, upgrade } = membership()
  expect(network).not.toHaveBeenCalled()
  const first = attempt('first')
  await expect(attempt('concurrent')).rejects.toMatchObject({ code: 'rate_limited' })
  usage.settle((await first).id, { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0 })
  expect(state).toMatchObject({ users: 1, tokens: 1, grants: 1, user: { quota: 200 } })
  state.user.quota -= 10
  const reopened = membership()
  reopened.usage.reject((await reopened.attempt('retry')).id)
  expect(state.grants).toBe(1)
  upgrade()
  reopened.usage.reject((await reopened.attempt('vip', 'flat')).id)
  expect(state.user.quota).toBe(2490)
  expect(state.grants).toBe(2)
  const gateway = openNewApi(db)
  await gateway.configure(subject, { ...policy, allowedModels: ['m', 'flat'], quotaDelta: 100 })
  clock.mockReturnValue(now + 1000)
  await expect(attempt('expired', 'flat')).rejects.toMatchObject({ code: 'model_not_allowed' })
  usage.reject((await attempt('free')).id)
  expect(state.user.quota).toBe(2590)
  await expect(gateway.credentials(subject, 'flat')).rejects.toMatchObject({ status: 403 })
  clock.mockReturnValue(now + 3600_000)
  state.user.quota = 180
  usage.reject((await attempt('next-day')).id)
  expect(state.user.quota).toBe(200)
  expect(state).toMatchObject({ users: 1, tokens: 1, grants: 4 })
})

it.each(['/api/user/', '/api/token/', 'busy'])('retries an interrupted member setup at %s after restart', async fault => {
  const { state } = remote()
  state.fault = fault
  const first = membership()
  await expect(first.attempt('setup')).rejects.toThrow(/网关|开通/)
  expect(first.accounts.dailyTotals(subject.id).reservedTokens).toBe(0)
  state.fault = ''
  const next = membership()
  next.usage.reject((await next.attempt('setup')).id)
  expect(state).toMatchObject({ users: 1, tokens: 1, grants: 1, user: { quota: 200 } })
  expect(db.prepare('SELECT count(*) AS n FROM new_api_operations').get()?.n).toBe(1)
})

it('blocks an unconfirmed automatic credit even after upgrading, and still permits revocation', async () => {
  const { state } = remote()
  state.fault = '/api/user/manage'
  const { attempt, upgrade } = membership()
  await expect(attempt('first')).rejects.toThrow(/待核对/)
  state.fault = ''
  upgrade()
  await expect(membership().attempt('later')).rejects.toThrow(/待核对/)
  await openNewApi(db).configure(subject, { ...policy, operationId: 'stop', enabled: false, quotaDelta: 0 })
  expect(state.grants).toBe(1)
  expect(db.prepare('SELECT token_id FROM new_api_accounts').get()?.token_id).toBeNull()
})

it('denies unpriced models and a tier change during provisioning before issuing credit', async () => {
  const { state, network } = remote()
  const { accounts, attempt, upgrade, usage } = membership()
  upgrade()
  const managed = membershipPolicy(db, [])
  managed.plans[1].allowedModels.push('missing')
  db.prepare('UPDATE membership_policy SET policy=?').run(JSON.stringify(managed))
  await expect(attempt('no-cost', 'missing')).rejects.toThrow(/价格|计价/)
  expect(network).not.toHaveBeenCalled()
  const hold = usage.reserve('m', 'vip', 10, 20, 1)
  const pending = accounts.credentials(subject, accounts.catalog().models[0], hold.funding)
  db.prepare('UPDATE membership_users SET expiresAt=0').run()
  await expect(pending).rejects.toThrow(/变更/)
  usage.reject(hold.id)
  expect(state.grants).toBe(0)
})

it('fetches the quota unit before metering static prices and rejects unavailable gateway permissions', async () => {
  const { state } = remote()
  const { accounts, attempt, usage } = membership()
  const model = accounts.catalog().models[0]
  model.cost = { input: 0.15, output: 0.6 }
  await accounts.preparePricing(subject, 'm')
  expect(model.cost.quotaPerUnit).toBe(500000)
  const allowed = await attempt('first')
  expect(state.user.quota).toBe(30)
  usage.settle(allowed.id, { input: 20, output: 10, totalTokens: 30, cacheRead: 0, cacheWrite: 0 })
  expect(accounts.dailyTotals(subject.id).usedMicros).toBe(10)
  state.fault = 'read'
  await expect(attempt('next')).rejects.toThrow(/管理权限/)
  expect(accounts.dailyTotals(subject.id).reservedMicros).toBe(0)
  expect(state.grants).toBe(1)
})

it.each(['direct', 'mock', undefined])('keeps %s independent of gateway setup', async mode => {
  const { network } = remote()
  vi.stubEnv('MODEL_GATEWAY', mode)
  const gateway = openNewApi(db)
  expect(await gateway.balance(subject)).toBeNull()
  await expect(gateway.configure(subject, policy)).rejects.toMatchObject({ status: 503 })
  await expect(gateway.credentials(subject, 'm')).rejects.toMatchObject({ status: 503 })
  expect(db.prepare('SELECT name FROM sqlite_schema').all()).toEqual([])
  expect(network).not.toHaveBeenCalled()
})

it('uses one proxy prefix for management and model credentials and checks Quota once', async () => {
  vi.stubEnv('NEW_API_URL', origin + '/tenant/gateway/v1/')
  vi.stubEnv('NEW_API_MIN_QUOTA', '5')
  const { state, network } = remote('/tenant/gateway')
  const gateway = openNewApi(db)
  await gateway.configure(subject, policy)
  network.mockClear()
  expect(await gateway.prepareCall!(subject, 'm', 31)).toBeNull()
  expect(network).toHaveBeenCalledOnce()
  expect(network.mock.calls[0][0]).toBe(origin + '/tenant/gateway/api/user/41')
  expect(await gateway.credentials(subject, 'm')).toEqual({ apiKey: 'sk-' + key, baseUrl: origin + '/tenant/gateway/v1' })
  state.user.quota = 1
  await expect(gateway.credentials(subject, 'm')).rejects.toThrow('额度不足')
  expect(await gateway.prepareCall!(subject, 'm', 1)).toBeNull()
  expect(await gateway.balance(subject)).toBe(1)
})

it.each(['/api/user/', '/api/token/'])('reconciles a lost %s response without duplicating accounts or keys', async path => {
  const { state } = remote()
  state.fault = path
  await expect(openNewApi(db).configure(subject, policy)).rejects.toThrow('模型网关暂不可用')
  state.fault = ''
  const gateway = openNewApi(db)
  await gateway.configure(subject, policy)
  await gateway.configure(subject, policy)
  expect(state).toMatchObject({ users: 1, tokens: 1, grants: 1 })
  expect(state.user.username).not.toContain(subject.id)
  expect(await gateway.balance(subject)).toBe(30)
  const row = db.prepare('SELECT secrets FROM new_api_accounts').get()!
  const bytes = Buffer.from(row.secrets as Uint8Array)
  for (const secret of [key, state.password, 'private-session', 'admin-secret']) expect(bytes.includes(secret)).toBe(false)
  await expect(gateway.configure(subject, { ...policy, quotaDelta: 1 })).rejects.toMatchObject({ status: 409 })
  await expect(gateway.configure({ ...subject, kind: 'operations' }, policy)).rejects.toMatchObject({ status: 409 })
  await expect(gateway.credentials(subject, 'other')).rejects.toMatchObject({ status: 403 })
})

it('blocks a lost adjustment even across adapter restarts and new operation IDs, but permits revocation', async () => {
  const { state } = remote()
  state.fault = '/api/user/manage'
  await expect(openNewApi(db).configure(subject, policy)).rejects.toThrow('待核对')
  state.fault = ''
  const gateway = openNewApi(db)
  await expect(gateway.configure(subject, policy)).rejects.toThrow('待核对')
  await expect(gateway.configure(subject, { ...policy, operationId: 'again' })).rejects.toThrow('待核对')
  await expect(gateway.credentials(subject, 'm')).rejects.toMatchObject({ status: 403 })
  await gateway.configure(subject, { ...policy, operationId: 'stop', enabled: false, quotaDelta: 0 })
  expect(state.grants).toBe(1)
  expect(await gateway.balance(subject)).toBe(30)
  await expect(gateway.credentials(subject, 'm')).rejects.toMatchObject({ status: 403 })
})

function adminHost() {
  vi.stubEnv('MODEL_ID', 'm')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_CATALOG', '')
  const host = fixture(db)
  createAccounts(host.services, host.app, openNewApi)
  const path = 'admin/model-accounts/' + subject.id
  return { ...host, save: (input: object, status = 200) => host.request(host.admin, path, input, status) }
}

const grant = { ...policy, monthlyTokens: 5000, version: 0 }
const disable = { ...grant, operationId: 'stop', enabled: false, quotaDelta: 0 }

it.each([disable, { ...disable, enabled: true, allowedModels: [] }])('permits revocation after a lost adjustment, enabled=$enabled', async revoke => {
  const { state, network } = remote()
  const first = adminHost()
  state.fault = 'body'
  await first.save(grant, 503)
  first.chat.close()
  const next = adminHost()
  state.fault = ''
  try {
    await next.request(next.alice, 'admin/model-accounts/alice', revoke, 403)
    await next.save({ ...revoke, quotaDelta: 1 }, 409)
    await next.save({ ...grant, operationId: 'again' }, 409)
    const [result, duplicate] = await Promise.all([next.save(revoke), next.save(revoke)])
    expect(result).toMatchObject({ enabled: revoke.enabled, allowedModels: revoke.allowedModels, version: 1 })
    expect(duplicate).toEqual(result)
    expect(await next.save(revoke)).toEqual(result)
    expect(db.prepare('SELECT token_id FROM new_api_accounts').get()?.token_id).toBeNull()
    expect(db.prepare("SELECT phase FROM new_api_operations WHERE operation_id='grant'").get()?.phase).toBe('adjusting')
    await next.save({ ...grant, version: 1, operationId: 'another' }, 409)
    await next.save({ ...revoke, version: 1, operationId: 'revoke-again' }, 409)
    expect(await next.save(grant)).toEqual(result)
    expect(await next.save(grant)).toEqual(result)
    expect(db.prepare("SELECT phase FROM new_api_operations WHERE operation_id='grant'").get()?.phase).toBe('done')
    expect(await next.request(next.alice, 'agent/settings')).toMatchObject({ enabled: false, remainingQuota: 30 })
    await expect(openNewApi(db).credentials(subject, 'm')).rejects.toMatchObject({ status: 403 })
    expect(state).toMatchObject({ tokens: 1, grants: 1 })
    expect(network.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1)
    await next.save({ ...grant, quotaDelta: 0, version: 1, operationId: 'enable' })
    expect(state).toMatchObject({ tokens: 2, grants: 1 })
  } finally {
    next.chat.close()
  }
})

it('resumes a torn revocation before the original adjustment and never assumes a missing receipt was paid', async () => {
  const { state, network } = remote()
  const first = adminHost()
  state.fault = '/api/user/manage'
  await first.save(grant, 503)
  state.fault = '/api/token/77'
  await first.save(disable, 503)
  first.chat.close()
  const next = adminHost()
  state.fault = ''
  try {
    await next.save(grant, 409)
    await next.save({ ...disable, monthlyTokens: 123 }, 409)
    await next.save({ ...disable, operationId: 'other' }, 409)
    expect(await next.save(disable)).toMatchObject({ enabled: false, version: 1 })
    await next.save(grant, 503)
    await next.save({ ...grant, operationId: 'again', version: 1 }, 409)
    expect(await next.request(next.alice, 'agent/settings')).toMatchObject({ enabled: false, remainingQuota: 30 })
    expect(db.prepare('SELECT operationId FROM agent_policy_changes WHERE result IS NULL').all()).toEqual([{ operationId: 'grant' }])
    expect(state).toMatchObject({ grants: 1, tokens: 1 })
    expect(network.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1)
  } finally {
    next.chat.close()
  }
})

it('retries a definite rejection, shares concurrent writes and rejects stale credentials', async () => {
  const { state } = remote()
  const gateway = openNewApi(db)
  state.fault = 'busy'
  await expect(gateway.configure(subject, policy)).rejects.toMatchObject({ status: 429 })
  state.fault = ''
  await Promise.all([gateway.configure(subject, policy), openNewApi(db).configure(subject, policy)])
  expect(state.grants).toBe(1)
  state.fault = 'read'
  expect(await gateway.balance(subject)).toBeNull()
  await expect(gateway.credentials(subject, 'm')).rejects.toMatchObject({ message: '模型网关拒绝了操作，请联系管理员。' })
  state.fault = ''
  state.user.role = 10
  await expect(gateway.credentials(subject, 'm')).rejects.toMatchObject({ status: 503 })
  state.user.role = 1
  const reading = gateway.credentials(subject, 'm')
  const disabling = gateway.configure(subject, { ...policy, operationId: 'stop', enabled: false, quotaDelta: 0 })
  await expect(reading).rejects.toThrow('待核对')
  await disabling
})

it('rotates the wrapping key and refuses a different gateway or untrusted URLs', async () => {
  const { network } = remote()
  await openNewApi(db).configure(subject, policy)
  vi.stubEnv('NEW_API_ENCRYPTION_KEY', randomBytes(32).toString('hex'))
  await expect(openNewApi(db).credentials(subject, 'm')).rejects.toMatchObject({ status: 503 })
  vi.stubEnv('NEW_API_PREVIOUS_ENCRYPTION_KEY', encryptionKey)
  await openNewApi(db).configure(subject, { ...policy, operationId: 'rotate', quotaDelta: 0 })
  vi.stubEnv('NEW_API_PREVIOUS_ENCRYPTION_KEY', undefined)
  expect(await openNewApi(db).credentials(subject, 'm')).toEqual({ apiKey: 'sk-' + key, baseUrl: origin + '/v1' })
  vi.stubEnv('NEW_API_URL', 'https://other.test')
  await expect(openNewApi(db).credentials(subject, 'm')).rejects.toMatchObject({ status: 503 })
  network.mockClear()
  for (const url of ['file:///private', 'https://user:pass@other.test', 'http://public.test', origin + '/?token=secret']) {
    vi.stubEnv('NEW_API_URL', url)
    await expect(openNewApi(db).configure(subject, policy)).rejects.toMatchObject({ status: 503 })
  }
  expect(network).not.toHaveBeenCalled()
})
