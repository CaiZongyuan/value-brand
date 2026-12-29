import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ConversationInsights, RunInsights } from '../../packages/contracts/agent.ts'
import { UserError, type App } from '../../packages/contracts/server.ts'
import { publicRun } from '../../packages/agent/insights.ts'

const page = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(48).default(24),
})

export function mountConversationInsights(app: App, db: DatabaseSync, visibleFrom: (room: string, user: string) => number,
  attachThinking: (runs: RunInsights[], userId: string) => void) {
  // A saved run ID must not restore access after leaving a room or rejoining with a new history window.
  app.use('/api/agent/runs/:runId', async (c, next) => {
    const userId = c.get('user').id
    const run = db.prepare(`SELECT r.roomId, source.seq AS sourceSeq, reply.seq AS replySeq
      FROM chat_runs r
      JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
      JOIN chat_messages reply ON reply.id=r.replyId AND reply.conversationId=r.roomId
      WHERE r.id=? AND r.requesterId=?`).get(c.req.param('runId'), userId)
    // Scheduled runs have no chat row. The single-run handler also checks the requester.
    if (run) {
      try {
        const start = visibleFrom(String(run.roomId), userId)
        if (Number(run.sourceSeq) < start || Number(run.replySeq) < start) throw new UserError('执行记录不存在。', 404)
      } catch (error) {
        if (!(error instanceof UserError)) throw error
        throw new UserError('执行记录不存在。', 404)
      }
    }
    await next()
  })

  app.get('/api/conversations/:id/insights', c => {
    const parsed = page.safeParse(c.req.query())
    if (!parsed.success) throw new UserError('请检查分页范围')
    const { before, limit } = parsed.data
    const roomId = c.req.param('id')
    const userId = c.get('user').id
    const start = visibleFrom(roomId, userId)
    // Use the existing (conversationId, seq) index. Never include prompts, raw replies or tool payloads.
    const rows = db.prepare(`SELECT reply.seq, reply.createdAt, r.id, a.progress, a.startedAt
      FROM chat_messages reply
      JOIN chat_runs r ON r.id=reply.runId AND r.replyId=reply.id AND r.roomId=reply.conversationId
      JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
      JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
      WHERE reply.conversationId=? AND reply.seq>=? AND reply.seq<?
        AND r.requesterId=? AND source.seq>=?
      ORDER BY reply.seq DESC LIMIT ?`).all(roomId, start, before ?? Number.MAX_SAFE_INTEGER, userId, start, limit + 1)
    const runs = rows.slice(0, limit).map(row => ({
      ...publicRun(String(row.progress), Number(row.startedAt), false),
      runId: String(row.id), replySeq: Number(row.seq), createdAt: Number(row.createdAt),
    }))
    if (c.req.query('thinking') === '1') attachThinking(runs, userId)
    return c.json({ runs, more: rows.length > limit } satisfies ConversationInsights)
  })
}
