import type { DatabaseSync } from 'node:sqlite'
import type { RunUsage } from '../../packages/agent/index.ts'
import type { ModelUsage } from './model.ts'

export function recordUsage(db: DatabaseSync, run: RunUsage) {
  db.prepare(`INSERT INTO community_usage (runId,finishedAt,model,status,inputTokens,outputTokens,totalTokens,cost)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(runId) DO UPDATE SET
        finishedAt=excluded.finishedAt, model=excluded.model, status=excluded.status,
        inputTokens=excluded.inputTokens, outputTokens=excluded.outputTokens,
        totalTokens=excluded.totalTokens, cost=excluded.cost
      WHERE community_usage.status='failed' AND excluded.status='succeeded'`)
    .run(run.runId, Date.now(), run.model, run.status, run.inputTokens, run.outputTokens, run.totalTokens, run.cost)
}

export function usageReport(db: DatabaseSync) {
  return db.prepare(`SELECT model, sum(status='succeeded') AS succeeded, sum(status='failed') AS failed,
      sum(status='stopped') AS stopped, count(totalTokens) AS metered,
      sum(inputTokens) AS inputTokens, sum(outputTokens) AS outputTokens, sum(totalTokens) AS totalTokens,
      CASE WHEN count(cost)=count(*) THEN sum(cost) END AS cost
    FROM community_usage WHERE finishedAt>=? GROUP BY model ORDER BY count(*) DESC, model`)
    .all(Date.now() - 30 * 86400000) as ModelUsage[]
}
