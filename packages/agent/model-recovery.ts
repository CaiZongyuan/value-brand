import type { DatabaseSync } from 'node:sqlite'
import { type Run, UserError } from '../contracts/server.ts'
import { missingResult, pendingCharge } from '../model-gateway/meter.ts'
import { logicalRun } from '../model-gateway/settlement.ts'

// The in-process faux provider observes cancellation at its next chunk. A real
// provider, or a reservation left by another process, has no such guarantee.
const mockStreams = new Map<string, Promise<void>>()

export function trackMockStream(attemptId: string) {
  let finish!: () => void
  mockStreams.set(attemptId, new Promise<void>(resolve => { finish = resolve }))
  return () => {
    mockStreams.delete(attemptId)
    finish()
  }
}

function previousCall(db: DatabaseSync, run: Run) {
  // Chat assigns a new execution ID to an explicit regeneration. Follow the original request through retries.
  return db.prepare(`WITH RECURSIVE lineage(id) AS (
    SELECT retryOf FROM chat_runs WHERE id=? AND requesterId=?
    UNION SELECT r.retryOf FROM chat_runs r JOIN lineage l ON l.id=r.id WHERE r.retryOf IS NOT NULL
  ) SELECT c.state,c.attemptId,c.mode,r.status FROM agent_model_calls c LEFT JOIN chat_runs r ON r.id=c.runId
    WHERE c.runId IN (SELECT id FROM lineage)
    AND (c.state IN ('reserved','unknown') OR (c.state='settled' AND c.reviewedAt IS NOT NULL AND c.hasResult=0)) LIMIT 1`)
    .get(run.id, run.requester.id)
}

export function pendingModelCleanup(db: DatabaseSync, run: Run, signal: AbortSignal) {
  if (!mockStreams.size || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_runs'").get()) return
  const prior = previousCall(db, run)
  if (prior?.status !== 'stopped' || prior.mode !== 'mock' || prior.state !== 'reserved') return
  const attemptId = String(prior.attemptId)
  return mockStreams.get(attemptId)?.then(() => {
    signal.throwIfAborted()
    const call = db.prepare('SELECT state,hasResult FROM agent_model_calls WHERE attemptId=?').get(attemptId)
    if (call?.state === 'settled') {
      if (!call.hasResult) throw missingResult()
      throw new UserError('原模型调用已完成，请核对结果。', 409)
    }
    if (call?.state !== 'rejected') throw pendingCharge()
  })
}

export function recoverModel(db: DatabaseSync, run: Run) {
  const prior = db.prepare(`SELECT state FROM agent_model_calls WHERE logicalRun=? AND hasResult=0
    AND (state IN ('reserved','unknown') OR (state='settled' AND reviewedAt IS NOT NULL))
    ORDER BY state='settled',id DESC LIMIT 1`).get(logicalRun(run.id))
  if (prior?.state === 'settled') throw missingResult()
  if (prior) throw pendingCharge()
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_runs'").get()) {
    const previous = previousCall(db, run)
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
