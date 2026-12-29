import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { AssistantMessage, AssistantMessageEvent, TranscriptContext } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { ContextItem, ModelRound, RunInsights } from '../contracts/agent.ts'
import type { Base, Run } from '../contracts/server.ts'
import { personalRun } from './context.ts'
import { archivedRounds } from './run-archive.ts'
import { requestContent, responseContent, visibleThinking, type Thinking } from './round-content.ts'

const item = z.object({
  kind: z.enum(['instructions', 'toolSchema', 'user', 'assistant', 'toolResult', 'input', 'toolCall']),
  name: z.string().optional(), tokens: z.int().nonnegative(), body: z.string().optional(),
  withheld: z.boolean().optional(), truncated: z.boolean().optional(),
})
const thinking = z.object({
  thinkingText: z.string().optional(), thinkingTruncated: z.boolean().optional(), thinkingWithheld: z.boolean().optional(),
})

function pack(items: ContextItem[]) {
  return deflateRawSync(JSON.stringify(items), { level: 1 })
}

function unpack(data: Uint8Array) {
  return z.array(item).parse(JSON.parse(inflateRawSync(data, { maxOutputLength: 4 * 1024 * 1024 }).toString()))
}

export function createRunContent({ db, dir }: Pick<Base, 'db'> & { dir?: string }) {
  db.exec('CREATE TABLE IF NOT EXISTS agent_round_content (' +
    'runId TEXT NOT NULL, position INTEGER NOT NULL, request BLOB NOT NULL, response BLOB, thinking TEXT, ' +
    'PRIMARY KEY(runId,position))')
  const active = new Map<string, { position: number; read: () => Thinking }>()

  function begin(run: Run, position: number, transcript: TranscriptContext, items: ContextItem[], key?: string) {
    if (!personalRun(run) || run.id.startsWith('plan:')) return
    const request = requestContent(transcript.messages, items, key)
    db.prepare('INSERT INTO agent_round_content(runId,position,request) VALUES(?,?,?)').run(run.id, position, pack(request.items))
    let partial: AssistantMessage | undefined
    // Pi's partial is cumulative. Project it only on a foreground read, never write the growing text per token.
    active.set(run.id, { position, read: () => partial ? visibleThinking(partial, request.blocked, key) : {} })
    return (event: AssistantMessageEvent) => {
      if ('partial' in event) {
        partial = event.partial
        return
      }
      active.delete(run.id)
      if (event.type !== 'done') return
      const { response, ...summary } = responseContent(event.message, request, key)
      db.prepare('UPDATE agent_round_content SET response=?,thinking=? WHERE runId=? AND position=?')
        .run(pack(response), JSON.stringify(summary), run.id, position)
    }
  }

  function attachLive(info: RunInsights) {
    const live = active.get(info.runId)
    if (!live) return
    const round = info.rounds?.find(part => part.index === live.position)
    if (round) Object.assign(round, live.read())
  }

  // Conversation polling may revisit the same terminal replies. Keep only their lightweight projections.
  const history = new Map<string, ModelRound[]>()
  function recover(info: RunInsights, userId: string, full: boolean) {
    if (!dir) return
    const key = JSON.stringify([userId, info.runId])
    const cached = history.get(key)
    if (!full && cached) {
      if (cached.length) info.rounds = cached
      return
    }
    let archive: ModelRound[]
    try {
      archive = archivedRounds(db, dir, info, userId)
    } catch {
      // A missing or incompatible local Pi file must not break the conversation feed.
      return
    }
    const brief = archive.map(({ items, response, ...round }) => round)
    if (history.size >= 24) history.delete(history.keys().next().value!)
    history.set(key, brief)
    if (archive.length) info.rounds = full ? archive : brief
  }

  function attachThinking(runs: RunInsights[], userId: string) {
    const selected = new Map(runs.map(run => [run.runId, run]))
    const recorded = new Set<string>()
    const rows = db.prepare('SELECT runId, position, thinking FROM agent_round_content ' +
      'WHERE runId IN (SELECT value FROM json_each(?))').all(JSON.stringify([...selected.keys()]))
    for (const row of rows) {
      recorded.add(String(row.runId))
      if (!row.thinking) continue
      const round = selected.get(String(row.runId))?.rounds?.find(part => part.index === row.position)
      if (round) Object.assign(round, thinking.parse(JSON.parse(String(row.thinking))))
    }
    for (const run of runs) {
      if (recorded.has(run.runId)) attachLive(run)
      else if (run.status === 'succeeded') recover(run, userId, false)
    }
  }

  function attachDetails(info: RunInsights, userId: string) {
    const rows = db.prepare('SELECT position, request, response, thinking FROM agent_round_content WHERE runId=?').all(info.runId)
    if (!rows.length) return recover(info, userId, true)
    if (!info.rounds?.length) return
    for (const row of rows) {
      const round = info.rounds.find(part => part.index === row.position)
      if (!round) continue
      round.items = unpack(row.request as Uint8Array)
      if (row.response) round.response = unpack(row.response as Uint8Array)
      if (row.thinking) Object.assign(round, thinking.parse(JSON.parse(String(row.thinking))))
    }
    attachLive(info)
  }
  return { begin, attachThinking, attachDetails, end(runId: string) { active.delete(runId) } }
}
