import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { createAccounts, period } from './accounts.ts'
import { meter } from './meter.ts'

const subject = { kind: 'user' as const, id: 'demo' }
const policy = { enabled: true, allowedModels: ['chat'], monthlyTokens: null, monthlyBudgetMicros: 100, version: 1 }

function open(db: DatabaseSync) {
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_ID', 'chat')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'chat', cost: { input: 1, output: 4, cacheRead: 0.5 } }]))
  return createAccounts({ db, users: () => [], notify: vi.fn(), community: false })
}

afterEach(() => { vi.unstubAllEnvs() })

it('binds competing widget reservations to the first payload even after a rejected attempt', () => {
  using db = new DatabaseSync(':memory:')
  const accounts = open(db)
  const first = meter(db, accounts, 'widget:one', subject)
  const competing = meter(db, accounts, 'widget:one', subject)
  const turn = 'widget:project:first'
  const initial = first.reserve('chat', turn, 100, 256, 1)
  expect(() => competing.reserve('chat', turn, 100, 256, 1)).toThrow(/待核对/)
  expect(() => competing.reserve('chat', 'widget:ask:second', 100, 256, 1)).toThrow(/调用编号/)
  first.reject(initial.id)
  expect(() => competing.reserve('chat', 'widget:project:second', 100, 256, 1)).toThrow(/调用编号/)
  const retry = competing.reserve('chat', turn, 100, 256, 1)
  expect(retry.attemptId).not.toBe(initial.attemptId)
  expect(accounts.totals(subject.id, period()).reservedTokens).toBe(356)
})

it('migrates historical calls without fabricating costs and preserves a legacy zero limit across restart', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE agent_model_calls(
    id INTEGER PRIMARY KEY, runId TEXT NOT NULL, subject TEXT NOT NULL, period TEXT NOT NULL, version INTEGER NOT NULL,
    startedAt INTEGER NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL,
    inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER);
    CREATE TABLE agent_policies(subject TEXT PRIMARY KEY, policy TEXT NOT NULL)`)
  const legacy = { enabled: true, monthlyTokens: 0, version: 2, allowedModels: ['chat'] }
  db.prepare('INSERT INTO agent_policies VALUES (?,?)').run(subject.id, JSON.stringify(legacy))
  db.prepare(`INSERT INTO agent_model_calls VALUES (1,'a',?,?,2,1,'turn','settled',0,3,4,7),
    (2,'b',?,?,2,1,'turn','reserved',20,NULL,NULL,NULL)`).run(subject.id, period(), subject.id, period())
  open(db)
  const accounts = open(db)
  expect(accounts.totals(subject.id, period())).toEqual({ usedTokens: 7, reservedTokens: 20,
    usedMicros: 0, reservedMicros: 0, unpricedCalls: 2 })
  expect(accounts.selection(subject).current).toEqual({ ...legacy, monthlyBudgetMicros: null })
  expect(() => meter(db, accounts, 'next', subject).reserve('chat', 'turn', 1, 4, 1)).toThrow(/额度不足/)
})

it('links legacy plan retries without changing original holds or losing a previously completed answer', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE agent_model_calls(
    id INTEGER PRIMARY KEY, runId TEXT NOT NULL, subject TEXT NOT NULL, period TEXT NOT NULL, version INTEGER NOT NULL,
    startedAt INTEGER NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL,
    inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER, pricing TEXT, reservedMicros INTEGER);
    CREATE TABLE agent_runs(runId TEXT PRIMARY KEY, subject TEXT NOT NULL, progress TEXT NOT NULL);
    INSERT INTO agent_model_calls VALUES(1,'plan:old:retry:1','demo','2026-01',2,10,'a','unknown',20,NULL,NULL,NULL,'{"input":1,"output":4}',30);
    INSERT INTO agent_model_calls VALUES(2,'plan:old:retry:1','demo','2026-01',2,11,'b','reserved',10,NULL,NULL,NULL,NULL,40);
    INSERT INTO agent_runs VALUES('plan:old:retry:1','demo','{"rounds":[{"callId":1,"status":"done"}]}')`)
  const accounts = open(db)
  const rows = () => db.prepare(`SELECT logicalRun,callId,attemptId,priceVersion,reserved,reservedMicros,hasResult,state
    FROM agent_model_calls ORDER BY id`).all()
  const migrated = rows()
  expect(migrated).toMatchObject([
    { logicalRun: 'plan:old', hasResult: 1, priceVersion: expect.any(String), state: 'unknown', reserved: 20, reservedMicros: 30 },
    { logicalRun: 'plan:old', hasResult: 0, priceVersion: null, state: 'unknown', reserved: 10, reservedMicros: 40 },
  ])
  expect(() => meter(db, accounts, 'plan:old:retry:2', subject).reserve('chat', 'b', 2, 10, 1)).toThrow(/费用待核对/)
  open(db)
  expect(rows()).toEqual(migrated)
})

it('limits output by remaining money, keeps prices fixed per call and releases rejected holds', () => {
  using db = new DatabaseSync(':memory:')
  const accounts = open(db)
  db.prepare('INSERT INTO agent_policies VALUES (?,?)').run(subject.id, JSON.stringify(policy))
  const usage = meter(db, accounts, 'run', subject)
  const attempt = usage.reserve('chat', 'one', 20, 1000, 1)
  expect(attempt.maxTokens).toBe(20)
  expect(accounts.totals(subject.id, period()).reservedMicros).toBe(100)
  expect(() => usage.reserve('chat', 'two', 2, 10, 1)).toThrow(/额度不足/)
  accounts.catalog().models[0].cost!.input = 2
  const counts = { input: 10, output: 5, cacheRead: 6, cacheWrite: 0, totalTokens: 21 }
  usage.settle(attempt.id, counts)
  usage.settle(attempt.id, counts)
  expect(accounts.totals(subject.id, period())).toMatchObject({ usedMicros: 33, reservedMicros: 0, usedTokens: 21 })
  const retry = usage.reserve('chat', 'two', 20, 10, 1)
  expect(retry.maxTokens).toBe(6)
  usage.settle(retry.id, undefined, 429)
  expect(accounts.totals(subject.id, period())).toMatchObject({ usedMicros: 33, reservedMicros: 0 })
  const pending = usage.reserve('chat', 'two', 20, 10, 1)
  usage.settle(pending.id)
  expect(accounts.totals(subject.id, period()).reservedMicros).toBe(64)
  const reopened = meter(db, open(db), 'run', subject)
  reopened.reconcile({ inputTokens: 26, outputTokens: 7, totalTokens: 33 })
  expect(reopened.totals()).toMatchObject({ costMicros: 61, unknown: 0 })
})

it('rounds per request to the configured New API quota unit and guards the full amount', () => {
  using db = new DatabaseSync(':memory:')
  const accounts = open(db)
  accounts.catalog().models[0].cost = { input: 0.15, output: 0.6, quotaPerUnit: 500000 }
  db.prepare('INSERT INTO agent_policies VALUES (?,?)').run(subject.id, JSON.stringify({ ...policy, monthlyBudgetMicros: 10 }))
  const usage = meter(db, accounts, 'gateway', subject)
  const attempt = usage.reserve('chat', 'one', 20, 10, 1)
  expect(accounts.totals(subject.id, period()).reservedMicros).toBe(10)
  usage.settle(attempt.id, { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 })
  expect(usage.totals().costMicros).toBe(10)
  expect(() => usage.reserve('chat', 'two', 1, 1, 1)).toThrow(/额度不足/)
})
