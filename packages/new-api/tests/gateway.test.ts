import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
    const expected = path === '/api/user/login' ? null : path.startsWith('/api/token/') ? 'Bearer private-session' : 'Bearer admin-secret'
    if (auth !== expected || options.redirect !== 'error') throw new Error('unexpected authentication')
    switch (options.method + ' ' + path) {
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
      case 'POST /api/token/77/key': return success({ key })
      case 'DELETE /api/token/77': token = undefined; break
      case 'POST /api/user/manage':
        if (state.fault === 'busy') return new Response('sensitive', { status: 429 })
        state.grants++
        user.quota += body.value
        break
      default: throw new Error('unexpected route')
    }
    if (state.fault === path) throw new Error('private-session ' + key)
    return success()
  })
  vi.stubGlobal('fetch', network)
  return { state, network }
}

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
