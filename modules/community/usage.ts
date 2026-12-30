import type { DatabaseSync } from 'node:sqlite'
import type { RunUsage } from '../../packages/agent/index.ts'
import type { ModelUsage, UsageTrends } from './model.ts'
import { dayMs, reportWindow } from './report.ts'

export function recordUsage(db: DatabaseSync, run: RunUsage) {
  db.prepare(`INSERT INTO community_usage (runId,finishedAt,model,status,inputTokens,outputTokens,totalTokens,cost)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(runId) DO UPDATE SET
        finishedAt=excluded.finishedAt, model=excluded.model, status=excluded.status,
        inputTokens=excluded.inputTokens, outputTokens=excluded.outputTokens,
        totalTokens=excluded.totalTokens, cost=excluded.cost
      WHERE community_usage.status='failed' AND excluded.status='succeeded'`)
    .run(run.runId, Date.now(), run.model, run.status, run.inputTokens, run.outputTokens, run.totalTokens, run.cost)
}

export function usageReport(db: DatabaseSync, from = Date.now() - 30 * dayMs, until = Date.now()) {
  return db.prepare(`SELECT model, sum(status='succeeded') AS succeeded, sum(status='failed') AS failed,
      sum(status='stopped') AS stopped, count(totalTokens) AS metered,
      sum(inputTokens) AS inputTokens, sum(outputTokens) AS outputTokens, sum(totalTokens) AS totalTokens,
      CASE WHEN count(cost)=count(*) THEN sum(cost) END AS cost
    FROM community_usage WHERE finishedAt BETWEEN ? AND ? GROUP BY model ORDER BY count(*) DESC, model`)
    .all(from, until) as ModelUsage[]
}

export function usageTrends(db: DatabaseSync, days?: string): UsageTrends {
  const range = reportWindow(days)
  const count = range.days === 7 ? 7 : 6
  const interval = range.days / count * dayMs
  const rows = db.prepare(`SELECT cast((finishedAt - ?) / ? AS integer) AS bucket, count(*) AS runs,
      count(totalTokens) AS metered, sum(totalTokens) AS tokens, count(cost) AS priced, sum(cost) AS cost
    FROM community_usage WHERE finishedAt BETWEEN ? AND ? GROUP BY bucket`)
    .all(range.from, interval, range.from, range.until)
  const periods = Array.from({ length: count }, (_, i) => {
    const start = range.from + i * interval
    const end = Math.min(range.until, start + interval - 1)
    const row = rows.find(item => item.bucket === i)
    return { start, end, runs: Number(row?.runs ?? 0), metered: Number(row?.metered ?? 0),
      tokens: row ? row.tokens as number | null : null, priced: Number(row?.priced ?? 0), cost: row ? row.cost as number | null : null }
  })
  return { ...range, periods, models: usageReport(db, range.from, range.until) }
}
