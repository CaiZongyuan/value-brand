import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from '@earendil-works/pi-ai'
import type { ModelRound, RunInsights } from '../contracts/agent.ts'
import { digest } from './context.ts'
import { measureContext } from './measurements.ts'
import { requestContent, responseContent } from './round-content.ts'

// Pre-snapshot versions stored the actual transcript in Pi. Opening the durable harness also runs
// schema migrations, so read its committed entries through a read-only connection instead.
function entries(path: string, runId: string) {
  const pi = new DatabaseSync(path, { readOnly: true, timeout: 100 })
  try {
    return pi.prepare(`SELECT e.record FROM entries e
      JOIN submissions s ON e.conversation_id=s.conversation_id
      WHERE s.request_id=? ORDER BY e.id`).all(runId)
  } finally {
    pi.close()
  }
}

export function archivedRounds(db: DatabaseSync, dir: string, info: RunInsights, userId: string) {
  const archive: ModelRound[] = []
  if (info.status !== 'succeeded' || info.runtime === 'device' || info.runtime === 'handoff') return archive
  const owner = db.prepare(`SELECT a.startedAt FROM chat_runs r
    JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
    JOIN chat_rooms c ON c.id=r.roomId AND c.kind IN ('main','topic')
    WHERE r.id=? AND c.ownerId=? AND r.requesterId=c.ownerId AND r.agentId='agent:'||c.ownerId AND c.closed=0`)
    .get(info.runId, userId)
  if (!owner) return archive
  const path = join(dir, 'agent', digest(info.runId) + '.sqlite')
  if (!existsSync(path)) return archive
  const calls = db.prepare(`SELECT turn,startedAt,inputTokens,outputTokens FROM agent_model_calls
    WHERE runId=? AND state='settled' AND turn NOT LIKE 'attachment:%' ORDER BY id`).all(info.runId)
  if (info.rounds?.length && calls.length !== info.rounds.length) return archive
  const messages: Message[] = []
  let position = 0
  for (const row of entries(path, info.runId)) {
    const entry = JSON.parse(String(row.record)) as { kind: string; model?: Message[] }
    for (const message of entry.model ?? []) {
      if (message.role === 'system' && !messages.some(part => part.role === 'system')) {
        // Pi commits the initial system entry after user input, then prepends it when calling the model.
        messages.unshift(message)
        continue
      }
      if (entry.kind === 'pi.assistant' && message.role === 'assistant') {
        const key = digest(messages.map(({ role, content }) => ({ role, content })))
        const call = calls[position]
        if (!call || call.turn !== key) return []
        const measured = measureContext({ messages }, [])
        const request = requestContent(messages, measured.items)
        const recorded = info.rounds?.[position]
        archive.push({
          ...measured, index: position + 1, status: 'done', offsetMs: Math.max(0, Number(call.startedAt) - Number(owner.startedAt)),
          durationMs: message.durationMs ?? null,
          inputTokens: call.inputTokens == null ? null : Number(call.inputTokens),
          outputTokens: call.outputTokens == null ? null : Number(call.outputTokens),
          ...recorded, items: request.items, ...responseContent(message, request),
        })
        position++
      }
      messages.push(message)
    }
  }
  // Never guess which round was retried or omitted, or rebuild past instructions from today's settings.
  return position === calls.length ? archive : []
}
