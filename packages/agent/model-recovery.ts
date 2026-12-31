import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contracts/server.ts'
import { missingResult, pendingCharge } from '../model-gateway/meter.ts'
import { logicalRun } from '../model-gateway/settlement.ts'

export function recoverModel(db: DatabaseSync, run: Run) {
  const prior = db.prepare(`SELECT state FROM agent_model_calls WHERE logicalRun=? AND hasResult=0
    AND (state IN ('reserved','unknown') OR (state='settled' AND reviewedAt IS NOT NULL))
    ORDER BY state='settled',id DESC LIMIT 1`).get(logicalRun(run.id))
  if (prior?.state === 'settled') throw missingResult()
  if (prior) throw pendingCharge()
  // Chat assigns a new execution ID to an explicit regeneration. Follow the original request through retries.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_runs'").get()) {
    const previous = db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT retryOf FROM chat_runs WHERE id=? AND requesterId=?
      UNION SELECT r.retryOf FROM chat_runs r JOIN lineage l ON l.id=r.id WHERE r.retryOf IS NOT NULL
    ) SELECT state FROM agent_model_calls WHERE runId IN (SELECT id FROM lineage)
      AND (state IN ('reserved','unknown') OR (state='settled' AND reviewedAt IS NOT NULL AND hasResult=0)) LIMIT 1`)
      .get(run.id, run.requester.id)
    if (previous?.state === 'settled') throw missingResult()
    if (previous) throw pendingCharge()
  }
  if (run.execution) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_device_steps'").get()) return
    // A matching rejection releases just the unfulfilled model intent. Tool intents keep their own receipts.
    db.prepare(`DELETE FROM agent_device_steps WHERE runId=? AND result IS NULL AND step LIKE 'round:%'
      AND 'rejected'=(SELECT state FROM agent_model_calls WHERE runId=? AND deviceStep=step ORDER BY id DESC LIMIT 1)`)
      .run(run.id, run.id)
    return
  }
  const release = db.prepare(`SELECT attemptId FROM agent_model_calls WHERE runId=? AND state='rejected'
    AND reviewedAt IS NOT NULL AND hasResult=0 AND turn NOT LIKE 'attachment:%' ORDER BY id DESC LIMIT 1`).get(run.id)
  return release?.attemptId as string | undefined
}
