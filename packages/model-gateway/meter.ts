import { hash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Usage } from '@earendil-works/pi-ai'
import type { ModelCost, RunInsights } from '../contracts/agent.ts'
import type { GatewaySubject } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import { dayStart } from '../membership/store.ts'
import { type Accounts, type MemberFunding, ModelError, period } from './accounts.ts'
import { billedMicros, charge, logicalCall, logicalRun } from './settlement.ts'

function insufficient(daily = false) {
  if (daily) return new ModelError('quota_exhausted', '今日剩余额度不足，请缩小请求或在北京时间零点重置后重试。', 429)
  return new ModelError('quota_exhausted', '本月剩余额度不足，请缩小请求或联系管理员补充额度。', 429)
}

type Counts = Pick<RunInsights, 'inputTokens' | 'outputTokens' | 'totalTokens'>
export type RawUsage = Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'totalTokens'> & { cost?: Usage['cost'] }

// USD per million tokens is also microdollars per token. Reserve for the most expensive input class.
function inputPrice(cost: ModelCost) {
  return Math.max(cost.input, cost.cacheRead ?? 0, cost.cacheWrite ?? 0)
}

export function pendingCharge() {
  return new ModelError('settlement_unknown', '费用待核对，请联系管理员核实上游回执。', 409)
}

export function missingResult() {
  return new ModelError('model_error', '模型调用已计费，结果缺失，投递状态待核对。', 409)
}

export function meter(db: DatabaseSync, accounts: Accounts, runId: string, subject: GatewaySubject & { role?: User['role'] }) {
  function reserve(model: string, turn: string, inputBound: number, outputLimit: number, minOutput: number) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const at = Date.now()
      const month = period(at)
      const day = dayStart(at)
      const current = accounts.check(subject, model, at)
      const { monthlyTokens, monthlyBudgetMicros, version, plan } = current
      const { mode, models } = accounts.catalog()
      const gateway = mode === 'new-api'
      const selected = models.find(item => item.id === model)!
      const { cost } = selected
      const callId = logicalCall(runId, subject.id, turn)
      const previous = db.prepare(`SELECT state FROM agent_model_calls WHERE callId=?
        AND state<>'rejected' ORDER BY id DESC LIMIT 1`).get(callId)
      if (previous?.state === 'unknown' || previous?.state === 'reserved') throw pendingCharge()
      if (previous) throw missingResult()
      // A widget request represents one prompt and recipient, even after a rejected attempt.
      // Check under the same writer lock as the reservation so competing workers cannot rebind it.
      if (runId.startsWith('widget:')) {
        const prior = db.prepare(`SELECT turn,mode,model,api,upstream FROM agent_model_calls
          WHERE runId=? AND subject=? ORDER BY id LIMIT 1`).get(runId, subject.id)
        if (prior && prior.turn !== turn) throw new ModelError('model_error', '调用编号已用于其他轻应用请求。', 409)
        if (prior && (prior.mode !== mode || prior.model !== model || prior.api !== selected.api ||
          prior.upstream !== (selected.upstream ?? model))) {
          throw new ModelError('model_error', '模型接收方已变更，请核对后重新发送。', 409)
        }
      }
      if (runId.startsWith('plan:') && db.prepare(`SELECT 1 FROM agent_model_calls
        WHERE logicalRun=? AND subject=? AND runId<>? AND state IN ('unknown','reserved')`)
        .get(logicalRun(runId), subject.id, runId)) throw pendingCharge()
      if (gateway && db.prepare("SELECT 1 FROM agent_model_calls WHERE subject=? AND state='reserved'").get(subject.id)) {
        throw new ModelError('rate_limited', '此账号已有模型请求在执行，请稍后重试。', 429)
      }
      let maxTokens = outputLimit
      const base = cost ? (cost.requestUsd ?? 0) * 1_000_000 + inputBound * inputPrice(cost) : 0
      let tokensLeft = Infinity
      let moneyLeft = Infinity
      function limit(window: string | number, tokens: number | null, budget?: number | null) {
        const daily = typeof window === 'number'
        const totals = accounts.totals(subject.id, window)
        if (tokens != null) {
          tokensLeft = Math.min(tokensLeft, tokens - totals.usedTokens - totals.reservedTokens)
          maxTokens = Math.min(maxTokens, tokensLeft - inputBound)
        }
        if (budget != null) {
          moneyLeft = Math.min(moneyLeft, budget - totals.usedMicros - totals.reservedMicros)
          if (moneyLeft <= 0 || moneyLeft < billedMicros(base, cost?.quotaPerUnit)) throw insufficient(daily)
          if (!cost) throw new ModelError('account_not_ready', '该模型缺少计价信息，请联系管理员。', 503)
          if (totals.unpricedCalls) {
            const interval = daily ? '今日' : '本月'
            throw new ModelError('account_not_ready', interval + '有调用缺少计价记录，请联系管理员核对费用。', 503)
          }
          const unit = cost.quotaPerUnit
          const available = unit ? Math.floor(moneyLeft * unit / 1_000_000) * 1_000_000 / unit : moneyLeft
          if (cost.output) maxTokens = Math.min(maxTokens, Math.floor((available - base) / cost.output))
        }
        if (maxTokens < minOutput) throw insufficient(daily)
        return totals
      }
      if (monthlyTokens != null || monthlyBudgetMicros != null) limit(month, monthlyTokens, monthlyBudgetMicros)
      const today = plan && limit(day, plan.dailyTokens, plan.dailyBudgetMicros)
      if (maxTokens < minOutput) throw insufficient()
      const hold = billedMicros(base + maxTokens * (cost?.output ?? 0), cost?.quotaPerUnit)
      if (!Number.isSafeInteger(hold) || hold > moneyLeft) throw insufficient(plan?.dailyBudgetMicros != null)
      if (gateway && plan && !cost?.quotaPerUnit) {
        throw new ModelError('account_not_ready', '模型缺少网关价格，请管理员同步 New API 定价。', 503)
      }
      const attemptId = randomUUID()
      const pricing = cost ? JSON.stringify(cost) : null
      const priceVersion = pricing && hash('sha256', pricing, 'base64url')
      const result = db.prepare(`INSERT INTO agent_model_calls(runId,subject,period,version,startedAt,turn,state,reserved,reservedMicros,pricing,
        logicalRun,callId,attemptId,mode,model,channelId,channel,upstream,api,priceVersion)
        VALUES (?,?,?,?,?,?,'reserved',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, subject.id, month, version, at, turn,
          inputBound + maxTokens, hold, pricing, logicalRun(runId), callId, attemptId, mode, model, selected.channelId ?? null,
          selected.channelName ?? mode, selected.upstream ?? model, selected.api, priceVersion)
      const id = result.lastInsertRowid
      let funding: MemberFunding | undefined
      if (gateway && today && cost?.quotaPerUnit) {
        // A flat fee buys one call. A token allowance bounds the most expensive token class.
        const rate = Math.max(inputPrice(cost), cost.output)
        const tokenCost = Number.isFinite(tokensLeft) ? (cost.requestUsd ?? 0) * 1_000_000 + tokensLeft * rate : Infinity
        const targetMicros = Math.max(hold, Math.min(tokenCost, moneyLeft))
        const snapshot = JSON.stringify([current, cost])
        const priced = new Set(accounts.catalog().models.filter(item => item.cost).map(item => item.id))
        funding = {
          day, targetMicros, spentMicros: today.usedMicros + today.reservedMicros,
          unit: cost.quotaPerUnit, allowedModels: current.allowedModels.filter(id => priced.has(id)),
          authorize() {
            const active = db.prepare("SELECT 1 FROM agent_model_calls WHERE id=? AND state='reserved'").get(id)
            const price = accounts.catalog().models.find(item => item.id === model)?.cost
            if (!active || JSON.stringify([accounts.check(subject, model), price]) !== snapshot) {
              throw new ModelError('account_not_ready', '模型额度或权限已变更，请重试。', 409)
            }
          },
        }
      }
      db.exec('COMMIT')
      return { id, attemptId, maxTokens, funding }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function reject(id: number | bigint) {
    db.prepare("UPDATE agent_model_calls SET state='rejected',reserved=0,reservedMicros=0 WHERE id=? AND runId=? AND state='reserved'").run(id, runId)
  }

  function record(id: number | bigint, usage: RawUsage, state: 'reserved' | 'unknown', hasResult = false) {
    const row = db.prepare('SELECT pricing FROM agent_model_calls WHERE id=? AND runId=? AND state=?').get(id, runId, state)
    if (!row) return
    const input = usage.input + usage.cacheRead + usage.cacheWrite
    const micros = charge(row.pricing as string | null, usage)
    db.prepare(`UPDATE agent_model_calls SET state='settled',reserved=0,reservedMicros=0,costMicros=?,
      inputTokens=?,outputTokens=?,totalTokens=?,hasResult=max(hasResult,?) WHERE id=? AND state=?`)
      .run(micros, input, usage.output, usage.totalTokens || input + usage.output, Number(hasResult), id, state)
  }

  function settle(id: number | bigint, usage?: RawUsage, httpStatus?: number, hasResult = false) {
    // Pi normalizes cached input out of usage.input and includes reasoning in usage.output.
    const input = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0
    const output = usage?.output ?? 0
    const total = usage?.totalTokens || input + output
    if (usage && [usage.input, usage.cacheRead, usage.cacheWrite, input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) && total > 0) {
      record(id, usage, 'reserved', hasResult)
    } else if (httpStatus && [400, 401, 403, 404, 422, 429].includes(httpStatus)) {
      reject(id)
    } else {
      db.prepare("UPDATE agent_model_calls SET state='unknown',hasResult=? WHERE id=? AND runId=? AND state='reserved'")
        .run(Number(hasResult), id, runId)
      return 'unknown'
    }
  }

  function totals(piOnly = false) {
    return db.prepare(`SELECT sum(inputTokens) AS inputTokens,sum(outputTokens) AS outputTokens,
      CASE WHEN count(*) FILTER(WHERE state<>'rejected')=count(costMicros) THEN sum(costMicros) END AS costMicros,
      sum(totalTokens) AS totalTokens,count(*) FILTER(WHERE state IN ('unknown','reserved')) AS unknown,
      count(*) FILTER(WHERE turn LIKE 'attachment:%') AS attachments
      FROM agent_model_calls WHERE runId=? AND (?=0 OR turn NOT LIKE 'attachment:%')`)
      .get(runId, Number(piOnly)) as Counts & { unknown: number; attachments: number; costMicros: number | null }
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
    const row = db.prepare(`SELECT id FROM agent_model_calls WHERE runId=? AND state='unknown'
      AND turn NOT LIKE 'attachment:%'`).get(runId)
    if (row) record(Number(row.id), { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: total }, 'unknown')
  }

  return { reserve, settle, reject, totals, reconcile }
}
