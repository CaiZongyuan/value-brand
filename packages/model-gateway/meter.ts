import type { DatabaseSync } from 'node:sqlite'
import type { Usage } from '@earendil-works/pi-ai'
import type { GatewaySubject } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import { type Accounts, ModelError, period } from './accounts.ts'

function insufficient() {
  return new ModelError('quota_exhausted', '本月剩余 Token 不足，请缩小请求或联系管理员补充额度。', 429)
}

export function meter(db: DatabaseSync, accounts: Accounts, runId: string, subject: GatewaySubject & { role?: User['role'] }) {
  function reserve(model: string, turn: string, inputBound: number, outputLimit: number) {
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
      let maxTokens = outputLimit
      if (monthlyTokens !== null) {
        const { used, held } = accounts.totals(subject.id, month)
        maxTokens = Math.min(maxTokens, monthlyTokens - used - held - inputBound)
        if (maxTokens < 1) throw insufficient()
      }
      const result = db.prepare(`INSERT INTO agent_model_calls(runId,subject,period,version,startedAt,turn,state,reserved)
        VALUES (?,?,?,?,?,?,'reserved',?)`).run(runId, subject.id, month, version, Date.now(), turn, inputBound + maxTokens)
      db.exec('COMMIT')
      return { id: result.lastInsertRowid, maxTokens }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function settle(id: number | bigint, usage: Usage, httpStatus?: number) {
    // Pi normalizes cached input out of usage.input and includes reasoning in usage.output.
    const input = usage.input + usage.cacheRead + usage.cacheWrite
    const output = usage.output
    const total = usage.totalTokens || input + output
    if ([input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) && total > 0) {
      db.prepare(`UPDATE agent_model_calls SET state='settled',reserved=0,inputTokens=?,outputTokens=?,totalTokens=?
        WHERE id=? AND state='reserved'`).run(input, output, total, id)
    } else if (httpStatus && [400, 401, 403, 404, 422, 429].includes(httpStatus)) {
      db.prepare("UPDATE agent_model_calls SET state='rejected',reserved=0 WHERE id=? AND state='reserved'").run(id)
    } else {
      db.prepare("UPDATE agent_model_calls SET state='unknown' WHERE id=? AND state='reserved'").run(id)
    }
  }

  function totals() {
    return db.prepare(`SELECT sum(inputTokens) AS inputTokens,sum(outputTokens) AS outputTokens,
      sum(totalTokens) AS totalTokens,count(*) FILTER(WHERE state='unknown') AS unknown
      FROM agent_model_calls WHERE runId=?`).get(runId) as {
        inputTokens: number | null; outputTokens: number | null; totalTokens: number | null; unknown: number
      }
  }

  return { reserve, settle, totals }
}
