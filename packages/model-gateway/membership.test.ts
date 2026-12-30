import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccountReport, AgentSettings } from '../contracts/agent.ts'
import type { Plan } from '../contracts/membership.ts'
import { dayStart, enroll, membershipPolicy } from '../membership/store.ts'
import { fixture } from '../messaging/tests/fixture.ts'
import { createAccounts, type Accounts } from './accounts.ts'
import { meter } from './meter.ts'

const subject = { kind: 'user' as const, id: 'alice', role: 'user' as const }
const settings = 'agent/settings'
const beforeMidnight = Date.parse('2026-12-31T15:59:59.999Z')
const models = [{ id: 'chat', cost: { input: 1, output: 4, cacheRead: 0.5 } },
  { id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.001 } }, { id: 'unpriced' }]
const counts = { input: 10, output: 5, cacheRead: 6, cacheWrite: 0, totalTokens: 21 }
let f: ReturnType<typeof fixture>
let accounts: Accounts

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(beforeMidnight)
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify(models))
  vi.stubEnv('MODEL_ID', 'chat')
  f = fixture()
  accounts = createAccounts(f.services, f.app)
})
afterEach(() => {
  f.chat.close()
  f.db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function setPlan(level: Plan['level'], change: Partial<Plan>) {
  const policy = membershipPolicy(f.db, models.map(m => m.id))
  Object.assign(policy.plans.find(p => p.level === level)!, change)
  f.db.prepare('INSERT OR REPLACE INTO membership_policy VALUES (1,?)').run(JSON.stringify(policy))
}

function upgrade() {
  f.db.prepare("UPDATE membership_users SET level='vip',expiresAt=? WHERE userId=?").run(beforeMidnight + 1, subject.id)
}

it('uses current tier and catalog for selection and live checks, while preserving explicit account restrictions', async () => {
  const get = () => f.request<AgentSettings>(f.alice, settings)
  const grant = { enabled: true, monthlyTokens: 250, allowedModels: ['flat', 'chat'], operationId: 'models', version: 0 }
  const path = 'admin/model-accounts/' + subject.id
  await f.request(f.alice, path, grant, 403)
  await f.request(f.admin, path, grant)
  expect((await get()).daily).toBeUndefined()
  expect((await get()).models.map(m => m.id)).toEqual(['flat', 'chat'])
  enroll(f.db, subject.id)
  const report = await f.request<AccountReport>(f.admin, 'admin/model-accounts')
  expect(report.accounts.find(row => row.id === subject.id)?.allowedModels).toEqual(['flat', 'chat'])
  await f.request(f.alice, settings, { model: 'flat', reasoning: 'off' }, 403)
  await f.request(f.alice, settings, { model: 'chat', reasoning: 'off', dailyTokens: 500000 }, 400)
  expect(await get()).toMatchObject({ model: 'chat', daily: { dailyTokens: 100000 }, monthlyTokens: 250 })
  setPlan('vip', { allowedModels: ['flat', 'gone', 'unpriced', 'chat'] })
  upgrade()
  const next = await f.request<AgentSettings>(f.alice, settings, { model: 'flat', reasoning: 'off' })
  expect(next.models.map(m => m.id)).toEqual(['flat', 'chat'])
  expect(next.daily?.dailyTokens).toBe(500000)
  expect(next.model).toBe('flat')
  vi.mocked(Date.now).mockReturnValue(beforeMidnight + 1)
  expect(() => accounts.check(subject, 'flat')).toThrow(/无权/)
  expect((await get()).model).toBe('chat')
  await f.request(f.admin, path, { ...grant, enabled: false, operationId: 'pause', version: 1 })
  expect((await get()).enabled).toBe(false)
  expect(() => accounts.check(subject, 'chat')).toThrow(/无权/)
})

it('keeps admins, operations and community outside managed policy and refuses pending account changes', async () => {
  const policy = membershipPolicy(f.db, models.map(m => m.id))
  policy.enabled = true
  policy.plans[0].allowedModels = ['flat']
  f.db.prepare('INSERT INTO membership_policy VALUES (1,?)').run(JSON.stringify(policy))
  expect((await f.request<AgentSettings>(f.bob, settings)).model).toBe('flat')
  expect((await f.request<AgentSettings>(f.admin, settings)).daily).toBeUndefined()
  expect(accounts.check({ kind: 'user', id: 'admin' }, 'unpriced').plan).toBeUndefined()
  for (const kind of ['community', 'operations'] as const) {
    expect(accounts.check({ kind, id: kind }, 'chat').plan).toBeUndefined()
  }
  f.db.prepare("INSERT INTO agent_policy_changes VALUES ('blocked',?,'admin','direct','{}',0,NULL)").run(subject.id)
  expect(() => accounts.check(subject, 'flat')).toThrow(/待核对/)
})

it('shares daily token holds across runs, keeps the call start day at settlement and applies the UTC month independently', () => {
  enroll(f.db, subject.id)
  setPlan('free', { dailyTokens: 30 })
  f.db.prepare('INSERT INTO agent_policies VALUES (?,?)').run(subject.id, JSON.stringify({
    enabled: true, version: 1, allowedModels: ['chat'], monthlyTokens: 40,
  }))
  const first = meter(f.db, accounts, 'first', subject)
  const other = meter(f.db, accounts, 'other', subject)
  const hold = first.reserve('chat', 'same', 10, 100, 1)
  expect(hold.maxTokens).toBe(20)
  expect(() => other.reserve('chat', 'a', 1, 10, 1)).toThrow(/今日/)
  expect(accounts.dailyTotals(subject.id)).toEqual({ usedTokens: 0, reservedTokens: 30, usedMicros: 0,
    reservedMicros: 90, resetsAt: beforeMidnight + 1 })
  vi.mocked(Date.now).mockReturnValue(beforeMidnight + 1)
  expect(accounts.dailyTotals(subject.id).reservedTokens).toBe(0)
  expect(() => other.reserve('chat', 'a', 10, 10, 1)).toThrow(/本月/)
  first.settle(hold.id, counts)
  first.settle(hold.id, counts)
  expect(accounts.dailyTotals(subject.id, beforeMidnight)).toMatchObject({ usedTokens: 21, usedMicros: 33, reservedTokens: 0 })
  expect(() => first.reserve('chat', 'same', 1, 1, 1)).toThrow(/待核对/)
  const retry = other.reserve('chat', 'a', 10, 100, 1)
  expect(retry.maxTokens).toBe(9)
  other.reject(retry.id)
  other.settle(other.reserve('chat', 'a', 10, 100, 1).id, counts)
  vi.mocked(Date.now).mockReturnValue(Date.parse('2027-01-01T00:00:00Z'))
  expect(other.reserve('chat', 'b', 1, 100, 1).maxTokens).toBe(8)
  expect(accounts.dailyTotals('bob').usedTokens).toBe(0)
})

it('carries unknown costs through restart, tier changes, and a later reconciliation without a second charge', () => {
  enroll(f.db, subject.id)
  setPlan('free', { dailyTokens: null, dailyBudgetMicros: 100 })
  setPlan('vip', { dailyTokens: null, dailyBudgetMicros: 1100 })
  const usage = meter(f.db, accounts, 'run', subject)
  const attempt = usage.reserve('chat', 'turn', 20, 1000, 1)
  expect(attempt.maxTokens).toBe(20)
  usage.settle(attempt.id)
  expect(() => usage.reserve('chat', 'another', 1, 2, 1)).toThrow(/今日/)
  upgrade()
  const reopened = createAccounts(f.services)
  const resumed = meter(f.db, reopened, 'run', subject)
  expect(() => resumed.reserve('chat', 'turn', 20, 10, 1)).toThrow(/待核对/)
  const paid = resumed.reserve('flat', 'another', 100, 10, 1)
  expect(reopened.dailyTotals(subject.id).reservedMicros).toBe(1100)
  resumed.settle(paid.id, counts)
  resumed.reconcile({ inputTokens: 26, outputTokens: 10, totalTokens: 36 })
  expect(reopened.dailyTotals(subject.id)).toMatchObject({ usedTokens: 36, usedMicros: 1030, reservedMicros: 0 })
  expect(() => resumed.reserve('chat', 'third', 100, 10, 1)).toThrow(/今日/)
})

it('stops zero, unpriced and unaccounted spend before dispatch', () => {
  enroll(f.db, subject.id)
  const usage = meter(f.db, accounts, 'run', subject)
  setPlan('free', { dailyTokens: 0 })
  expect(() => usage.reserve('chat', 'zero', 1, 2, 1)).toThrow(/为零/)
  setPlan('free', { dailyTokens: null, dailyBudgetMicros: 0 })
  expect(() => usage.reserve('chat', 'zero', 1, 2, 1)).toThrow(/为零/)
  setPlan('free', { dailyBudgetMicros: 200, allowedModels: ['unpriced', 'chat'] })
  expect(() => usage.reserve('unpriced', 'first', 1, 2, 1)).toThrow(/缺少计价/)
  setPlan('free', { dailyTokens: 100, dailyBudgetMicros: null })
  usage.settle(usage.reserve('unpriced', 'first', 1, 2, 1).id)
  setPlan('free', { dailyTokens: null, dailyBudgetMicros: 200 })
  expect(() => usage.reserve('chat', 'next', 1, 2, 1)).toThrow(/缺少计价/)
  expect(accounts.dailyTotals(subject.id).resetsAt).toBe(dayStart(beforeMidnight) + 86400_000)
})
