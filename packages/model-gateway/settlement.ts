import { hash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ModelCost } from '../contracts/agent.ts'
import type { ModelReceipt, PendingModelCall } from '../contracts/gateway.ts'
import { type Notify, UserError } from '../contracts/server.ts'
import type { RawUsage } from './meter.ts'

const count = z.int().nonnegative()
const reference = { attemptId: z.uuid(), receiptId: z.string().trim().regex(/^[a-zA-Z0-9._:-]{1,128}$/) }
const receipt = z.discriminatedUnion('outcome', [
  z.strictObject({ ...reference, outcome: z.literal('not-charged') }),
  z.strictObject({ ...reference, outcome: z.literal('charged'), input: count, output: count,
    cacheRead: count.default(0), cacheWrite: count.default(0), costMicros: count.optional() }),
])

export function logicalRun(runId: string) {
  return runId.startsWith('plan:') ? runId.replace(/:(?:retry|refresh):\d+$/, '') : runId
}

export function logicalCall(runId: string, subject: string, turn: string) {
  return hash('sha256', JSON.stringify([subject, logicalRun(runId), turn]), 'base64url')
}

export function scheduledCharge(db: DatabaseSync, owner: string, execution: string) {
  // The personal scheduler also runs without a model service, for ordinary reminders.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_model_calls'").get()) return
  const row = db.prepare(`SELECT state FROM agent_model_calls WHERE logicalRun=? AND subject=? AND hasResult=0
    AND (state IN ('reserved','unknown') OR (state='settled' AND (mode IS NOT NULL OR reviewedAt IS NOT NULL)))
    ORDER BY state='settled',id DESC LIMIT 1`).get(execution, owner)
  if (row) return row.state === 'settled' ? 'charged' : 'pending'
}

export function initSettlement(db: DatabaseSync) {
  const columns = new Set(db.prepare('PRAGMA table_info(agent_model_calls)').all().map(row => row.name))
  const additions = {
    costMicros: 'INTEGER', reservedMicros: 'INTEGER NOT NULL DEFAULT 0', pricing: 'TEXT',
    logicalRun: 'TEXT', callId: 'TEXT', attemptId: 'TEXT', mode: 'TEXT', model: 'TEXT', channelId: 'TEXT',
    channel: 'TEXT', upstream: 'TEXT', api: 'TEXT', priceVersion: 'TEXT', hasResult: 'INTEGER NOT NULL DEFAULT 0',
    receiptId: 'TEXT', review: 'TEXT', reviewedBy: 'TEXT', reviewedAt: 'INTEGER', deviceStep: 'TEXT',
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [name, type] of Object.entries(additions)) {
      if (!columns.has(name)) db.exec('ALTER TABLE agent_model_calls ADD COLUMN ' + name + ' ' + type)
    }
    const update = db.prepare('UPDATE agent_model_calls SET logicalRun=?,callId=?,attemptId=?,priceVersion=? WHERE id=?')
    const legacy = db.prepare('SELECT id,runId,subject,turn,pricing FROM agent_model_calls WHERE attemptId IS NULL')
    for (const row of legacy.iterate()) {
      const runId = String(row.runId)
      const version = row.pricing ? hash('sha256', String(row.pricing), 'base64url') : null
      update.run(logicalRun(runId), logicalCall(runId, String(row.subject), String(row.turn)), randomUUID(), version, row.id)
    }
    if (!columns.has('hasResult') && db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get()) {
      // Old Pi journals can own a completed answer even when the provider omitted usage.
      db.exec(`UPDATE agent_model_calls AS c SET hasResult=1 WHERE state IN ('unknown','reserved') AND EXISTS (
        SELECT 1 FROM agent_runs r, json_each(r.progress,'$.rounds') AS round
        WHERE r.runId=c.runId AND r.subject=c.subject AND json_valid(r.progress)
          AND json_extract(round.value,'$.callId')=c.id AND json_extract(round.value,'$.status')='done')`)
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS agent_attempt ON agent_model_calls(attemptId);
      CREATE UNIQUE INDEX IF NOT EXISTS agent_receipt ON agent_model_calls(receiptId) WHERE receiptId IS NOT NULL;
      CREATE INDEX IF NOT EXISTS agent_logical_call ON agent_model_calls(callId);
      CREATE INDEX IF NOT EXISTS agent_logical_run ON agent_model_calls(logicalRun,subject);
      CREATE INDEX IF NOT EXISTS agent_unresolved ON agent_model_calls(state) WHERE state='unknown';
      UPDATE agent_model_calls SET state='unknown' WHERE state='reserved';
      COMMIT`)
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function billedMicros(amount: number, unit?: number) {
  if (!unit || amount === 0) return Math.ceil(amount)
  // New API rounds each request to whole weighted units, with a minimum charge of one unit.
  const quota = Math.max(1, Math.round(amount * unit / 1_000_000))
  return Math.ceil(quota * 1_000_000 / unit)
}

export function charge(pricing: string | null, usage: RawUsage) {
  if (usage.cost?.totalFromProvider) {
    const actual = Math.ceil(usage.cost.total * 1_000_000)
    if (Number.isSafeInteger(actual) && actual >= 0) return actual
  }
  if (!pricing) return null
  const cost: ModelCost = JSON.parse(pricing)
  const amount = (cost.requestUsd ?? 0) * 1_000_000 + cost.input * usage.input + cost.output * usage.output +
    (cost.cacheRead ?? cost.input) * usage.cacheRead + (cost.cacheWrite ?? cost.input) * usage.cacheWrite
  return billedMicros(amount, cost.quotaPerUnit)
}

export function pendingCalls(db: DatabaseSync): PendingModelCall[] {
  const rows = db.prepare(`SELECT attemptId,callId,subject,startedAt,mode,channel,upstream,api,reserved,reservedMicros,
    pricing,hasResult FROM agent_model_calls WHERE state='unknown' ORDER BY startedAt,id`).all()
  return rows.map(({ pricing, hasResult, ...row }) => ({ ...row, hasResult: !!hasResult,
    cost: pricing ? JSON.parse(String(pricing)) : undefined } as PendingModelCall))
}

export function reviewCall(db: DatabaseSync, actor: string, input: unknown, notify?: Notify) {
  const parsed = receipt.safeParse(input)
  if (!parsed.success) throw new UserError('请核对回执编号和实际用量。')
  const data = parsed.data satisfies ModelReceipt
  const review = JSON.stringify(data)
  const conflict = () => new UserError('回执已使用或此次调用已核对，请刷新后查看。', 409)
  db.exec('BEGIN IMMEDIATE')
  try {
    const row = db.prepare('SELECT subject,state,pricing,review,hasResult FROM agent_model_calls WHERE attemptId=?').get(data.attemptId)
    if (!row) throw new UserError('模型调用不存在。', 404)
    const charged = data.outcome === 'charged'
    const state = charged ? 'settled' : 'rejected'
    if (row.review !== review) {
      if (row.state !== 'unknown' || db.prepare('SELECT 1 FROM agent_model_calls WHERE receiptId=?').get(data.receiptId)) throw conflict()
      const tokens = charged ? data.input + data.cacheRead + data.cacheWrite : 0
      const total = charged ? tokens + data.output : 0
      const micros = charged ? data.costMicros ?? charge(row.pricing as string | null, { ...data, totalTokens: total }) : null
      if (!Number.isSafeInteger(total) || (micros !== null && !Number.isSafeInteger(micros)) ||
        (charged && total === 0 && !micros)) throw new UserError('请核对实际用量与费用。')
      db.prepare(`UPDATE agent_model_calls SET state=?,inputTokens=?,outputTokens=?,totalTokens=?,costMicros=?,
        reserved=0,reservedMicros=0,receiptId=?,review=?,reviewedBy=?,reviewedAt=? WHERE attemptId=? AND state='unknown'`)
        .run(state, charged ? tokens : null, charged ? data.output : null, charged ? total : null, micros,
          data.receiptId, review, actor, Date.now(), data.attemptId)
      if (row.subject !== 'community' && row.subject !== 'operations') notify?.(String(row.subject), 'agent', 'settings')
      notify?.(actor, 'agent', 'model-accounts')
    }
    db.exec('COMMIT')
    return { attemptId: data.attemptId, state, hasResult: !!row.hasResult }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
