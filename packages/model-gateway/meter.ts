import type { DatabaseSync } from 'node:sqlite'
import type { Usage } from '@earendil-works/pi-ai'
import type { RunInsights } from '../contracts/agent.ts'
import type { GatewaySubject } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import { type Accounts, ModelError, period } from './accounts.ts'

function insufficient() {
  return new ModelError('quota_exhausted', '本月剩余 Token 不足，请缩小请求或联系管理员补充额度。', 429)
}

type Counts = Pick<RunInsights, 'inputTokens' | 'outputTokens' | 'totalTokens'>
export type RawUsage = Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'totalTokens'>

export function meter(db: DatabaseSync, accounts: Accounts, runId: string, subject: GatewaySubject & { role?: User['role'] }) {
  function reserve(model: string, turn: string, inputBound: number, outputLimit: number, minOutput: number) {
    const month = period()
    db.exec('BEGIN IMMEDIATE')
    try {
      const { monthlyTokens, version } = accounts.check(subject, model)
      const gateway = accounts.catalog().mode === 'new-api'
      // A crash after the provider call but before Pi committed its reply must not trigger a second charge.
      const previous = db.prepare(`SELECT state FROM agent_model_calls WHERE runId=? AND turn=?
        AND state<>'rejected' ORDER BY id DESC LIMIT 1`).get(runId, turn)
      if (previous && (previous.state === 'settled' || gateway || monthlyTokens !== null)) {
        throw new ModelError('settlement_unknown', '上次模型调用结果待核对，请联系管理员。', 409)
      }
      if (gateway && db.prepare("SELECT 1 FROM agent_model_calls WHERE subject=? AND state='reserved'").get(subject.id)) {
        throw new ModelError('rate_limited', '此账号已有模型请求在执行，请稍后重试。', 429)
      }
      let maxTokens = outputLimit
      if (monthlyTokens !== null) {
        const { used, held } = accounts.totals(subject.id, month)
        maxTokens = Math.min(maxTokens, monthlyTokens - used - held - inputBound)
      }
      if (maxTokens < minOutput) throw insufficient()
      const result = db.prepare(`INSERT INTO agent_model_calls(runId,subject,period,version,startedAt,turn,state,reserved)
        VALUES (?,?,?,?,?,?,'reserved',?)`).run(runId, subject.id, month, version, Date.now(), turn, inputBound + maxTokens)
      db.exec('COMMIT')
      return { id: result.lastInsertRowid, maxTokens }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function reject(id: number | bigint) {
    db.prepare("UPDATE agent_model_calls SET state='rejected',reserved=0 WHERE id=? AND state='reserved'").run(id)
  }

  function settle(id: number | bigint, usage?: RawUsage, httpStatus?: number) {
    // Pi normalizes cached input out of usage.input and includes reasoning in usage.output.
    const input = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0
    const output = usage?.output ?? 0
    const total = usage?.totalTokens || input + output
    if ([input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) && total > 0) {
      db.prepare(`UPDATE agent_model_calls SET state='settled',reserved=0,inputTokens=?,outputTokens=?,totalTokens=?
        WHERE id=? AND state='reserved'`).run(input, output, total, id)
    } else if (httpStatus && [400, 401, 403, 404, 422, 429].includes(httpStatus)) {
      reject(id)
    } else {
      db.prepare("UPDATE agent_model_calls SET state='unknown' WHERE id=? AND state='reserved'").run(id)
    }
  }

  function totals(piOnly = false) {
    return db.prepare(`SELECT sum(inputTokens) AS inputTokens,sum(outputTokens) AS outputTokens,
      sum(totalTokens) AS totalTokens,count(*) FILTER(WHERE state IN ('unknown','reserved')) AS unknown,
      count(*) FILTER(WHERE turn LIKE 'attachment:%') AS attachments
      FROM agent_model_calls WHERE runId=? AND (?=0 OR turn NOT LIKE 'attachment:%')`)
      .get(runId, Number(piOnly)) as Counts & { unknown: number; attachments: number }
  }

  // Pi stores an independent cumulative meter per run. Attribute a difference only if it has one possible
  // destination. Keep the original month's hold when the journal is incomplete or the split is ambiguous.
  function reconcile(measured: Counts) {
    if (measured.totalTokens === null || measured.inputTokens === null || measured.outputTokens === null) return
    const known = totals(true)
    if (known.unknown !== 1) return
    const input = measured.inputTokens - (known.inputTokens ?? 0)
    const output = measured.outputTokens - (known.outputTokens ?? 0)
    const total = measured.totalTokens - (known.totalTokens ?? 0)
    if (input <= 0 || output < 0 || input + output !== total) return
    db.prepare(`UPDATE agent_model_calls SET state='settled',reserved=0,inputTokens=?,outputTokens=?,totalTokens=?
      WHERE runId=? AND state='unknown' AND turn NOT LIKE 'attachment:%'`).run(input, output, total, runId)
  }

  return { reserve, settle, reject, totals, reconcile }
}
