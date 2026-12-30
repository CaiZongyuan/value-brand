import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../auth/testing.ts'
import { jsonPost } from '../contracts/index.ts'
import { membershipAdminPath as adminPath, membershipPath as path } from '../contracts/membership.ts'
import { createAccounts } from '../model-gateway/accounts.ts'
import { mountMembership } from './routes.ts'
import { activePlan, dayStart, enroll } from './store.ts'

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('AUTH_BOOTSTRAP_FILE', undefined)
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'simple' }, { id: 'plus', cost: { input: 2, output: 6 } }]))
  vi.stubEnv('MODEL_ID', 'simple')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function setup() {
  const { app, auth, db, notify, close, login } = await testServer()
  onTestFinished(close)
  const base = { db, notify, users: auth.users, community: false, dir: '' }
  const accounts = createAccounts(base, app)
  mountMembership(app, base, accounts)
  const user = await login()
  const admin = await login('admin@example.test')
  const url = adminPath + '/members/' + user.user.id
  function send(route: string, body?: unknown, actor = user) {
    const options = body ? jsonPost(body) : {}
    return app.request(route, { ...options, headers: { ...actor.headers, 'Content-Type': 'application/json' } })
  }
  return { user, admin, db, url, send }
}

test('申请只改变待办，审批、续期、到期和重放都按账号和版本执行', async () => {
  const { send, admin, url, db, user } = await setup()
  const request = { operationId: randomUUID(), level: 'vip', version: 0, policyVersion: 0 }
  expect((await send(adminPath)).status).toBe(403)
  expect((await send(url, { ...request, days: 100, action: 'set' })).status).toBe(403)
  expect((await send(path + '/request', { ...request, days: 100 })).status).toBe(400)
  const apply = () => send(path + '/request', request)
  const [first, retry] = await Promise.all([apply(), apply()])
  expect(first.status).toBe(200)
  expect(retry.status).toBe(200)
  const pending = await first.json()
  expect(pending).toMatchObject({ level: 'free', pending: { id: request.operationId, level: 'vip' }, version: 1 })
  expect(pending.models[1]).toEqual({ id: 'plus', label: 'plus' })
  expect(pending.members).toBeUndefined()
  expect((await send(adminPath, undefined, admin)).status).toBe(200)
  const approve = { operationId: randomUUID(), action: 'approve', requestId: request.operationId, version: 1, days: 30, level: 'vip' }
  expect((await send(url, { ...approve, level: 'pro' }, admin)).status).toBe(409)
  expect((await send(url, { ...approve, requestId: randomUUID() }, admin)).status).toBe(409)
  expect((await send(url, approve, admin)).status).toBe(200)
  expect((await send(url, approve, admin)).status).toBe(200)
  const granted = await (await send(path)).json()
  expect(granted).toMatchObject({ level: 'vip', version: 2, pending: null, managed: true })
  expect((await send('/api/agent/settings', { model: 'plus', reasoning: 'off' })).status).toBe(200)
  expect(await (await send('/api/agent/settings')).json()).toMatchObject({ model: 'plus', enabled: true })
  expect((await send(url, { ...approve, days: 31 }, admin)).status).toBe(409)
  const extend = { action: 'extend', version: 2, level: 'vip', days: 7, operationId: randomUUID() }
  const results = await Promise.all([send(url, extend, admin), send(url, { ...extend, operationId: randomUUID() }, admin)])
  expect(results.map(row => row.status).sort()).toEqual([200, 409])
  const renewed = await (await send(path)).json()
  expect(renewed.expiresAt).toBe(granted.expiresAt + 7 * 86400000)
  expect(activePlan(db, user.user.id, ['simple', 'plus'], renewed.expiresAt - 1)?.level).toBe('vip')
  expect(activePlan(db, user.user.id, ['simple', 'plus'], renewed.expiresAt)?.level).toBe('free')
  db.prepare("UPDATE auth_user SET role='user' WHERE id=?").run(admin.user.id)
  expect((await send(url, extend, admin)).status).toBe(403)
})

test('个人模型白名单约束升级页权益，暂停账号无法提交申请', async () => {
  const { user, admin, send } = await setup()
  const modelPath = '/api/admin/model-accounts/' + user.user.id
  const grant = { version: 0, operationId: randomUUID(), enabled: true, monthlyTokens: null, allowedModels: ['simple'] }
  expect((await send(modelPath, grant, admin)).status).toBe(200)
  const offer = await (await send(path)).json()
  expect(offer.models).toEqual([{ id: 'simple', label: 'simple' }])
  expect(offer.plans[1].allowedModels).toEqual(['simple'])
  expect((await send(modelPath, { ...grant, version: 1, operationId: randomUUID(), enabled: false }, admin)).status).toBe(200)
  const request = { operationId: randomUUID(), level: 'vip', version: 0, policyVersion: 0 }
  expect((await send(path + '/request', request)).status).toBe(409)
})

test('新会员默认有免费额度，存量会员由管理员一键应用，金额需定价，取消申请不能再审批', async () => {
  const { send, admin, db, user, url } = await setup()
  const getPlan = () => activePlan(db, user.user.id, ['simple', 'plus'])
  expect(getPlan()).toBeUndefined()
  enroll(db, user.user.id)
  expect(getPlan()?.dailyTokens).toBe(100000)
  const { policy, members } = await (await send(adminPath, undefined, admin)).json()
  const other = members.find((row: { user: { id: string } }) => row.user.id !== user.user.id)
  expect(other.managed).toBe(false)
  const input = { ...policy, operationId: randomUUID(), enabled: true }
  const save = () => send(adminPath + '/policy', input, admin)
  input.plans[0].dailyBudgetMicros = 90000
  expect((await save()).status).toBe(400)
  input.plans[0].dailyTokens = null
  expect((await save()).status).toBe(400)
  input.plans[0].allowedModels = ['plus']
  expect((await save()).status).toBe(200)
  expect((await save()).status).toBe(200)
  expect(activePlan(db, other.user.id, ['simple', 'plus'])?.dailyBudgetMicros).toBe(90000)
  const apply = { operationId: randomUUID(), level: 'pro', version: 0, policyVersion: 0 }
  expect((await send(path + '/request', apply)).status).toBe(409)
  expect((await send(path + '/request', { ...apply, policyVersion: 1 })).status).toBe(200)
  const cancel = { operationId: randomUUID(), requestId: apply.operationId, version: 1 }
  expect((await send(path + '/cancel', cancel)).status).toBe(200)
  expect((await send(url, { ...cancel, operationId: randomUUID(), action: 'approve', level: 'pro', days: 7 }, admin)).status).toBe(409)
  expect((await (await send(path)).json()).pending).toBeNull()
  expect(dayStart(Date.parse('2026-12-31T16:00:01Z'))).toBe(Date.parse('2026-12-31T16:00:00Z'))
})
