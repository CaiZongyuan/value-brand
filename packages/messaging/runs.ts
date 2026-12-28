import { randomUUID } from 'node:crypto'
import type { Message, Participant } from '../contracts/index.ts'
import { UserError, type Run } from '../contracts/server.ts'
import type { Room, Store } from './store.ts'

type Job = {
  id: string
  roomId: string
  requesterId: string
  agentId: string
  sourceId: string
  replyId: string
  audienceVersion: number
  status: 'queued' | 'running' | 'sent' | 'failed' | 'stopped'
  historyIds: string | null
  claim: string | null
}

function failure(error: unknown) {
  if (error instanceof UserError) return error.message
  if (error instanceof Error && error.name === 'TimeoutError') return '模型响应超时，请重试。'
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 401 || status === 403) return '模型服务拒绝访问，请联系管理员检查服务配置。'
  if (status === 429) return '模型服务请求过于频繁，请稍后重试。'
  if (typeof status === 'number' && status >= 400 && status <= 599) return '模型服务返回 HTTP ' + status + '，请稍后重试。'
  return '助手未能完成回复，请稍后重试。'
}

const concurrency = 4

export function createRuns(store: Store) {
  const { db, services } = store
  const active = new Map<string, AbortController>()
  const claim = randomUUID()
  let closed = false

  // Single server per instance. Retain the Pi request ID, history selection and partial reply on restart.
  db.exec("UPDATE chat_runs SET status='queued',claim=NULL WHERE status='running'")

  function job(id: string): Job {
    const found = db.prepare('SELECT * FROM chat_runs WHERE id=?').get(id) as Job | undefined
    if (!found) throw new UserError('任务不存在', 404)
    return found
  }

  function enqueue(room: Room, source: Message, agent: Participant, retryOf?: string) {
    const id = randomUUID()
    const waiting = active.size >= concurrency || db.prepare(`SELECT 1 FROM chat_runs WHERE roomId=? AND agentId=?
      AND status IN ('queued','running') LIMIT 1`).get(room.id, agent.id)
    const text = waiting ? '排队中…' : ''
    const reply = store.append(room.id, agent, { text, replyTo: source.id }, { runId: id })
    db.prepare(`INSERT INTO chat_runs(id,roomId,requesterId,agentId,sourceId,replyId,audienceVersion,status,retryOf)
      VALUES (?,?,?,?,?,?,?,'queued',?)`)
      .run(id, room.id, source.sender.id, agent.id, source.id, reply.id, room.audienceVersion, retryOf ?? null)
    queueMicrotask(pump)
    return reply.id
  }

  function stop(work: Job) {
    const result = db.prepare("UPDATE chat_runs SET status='stopped' WHERE id=? AND status IN ('queued','running')")
      .run(work.id)
    if (result.changes) store.revise(work.roomId, work.replyId, 'stopped', work.historyIds === null ? '' : undefined)
  }

  function audienceChanged(roomId: string) {
    db.prepare('UPDATE chat_rooms SET audienceVersion=audienceVersion+1,updatedAt=? WHERE id=?').run(Date.now(), roomId)
    const pending = db.prepare("SELECT * FROM chat_runs WHERE roomId=? AND status IN ('queued','running')")
      .all(roomId) as Job[]
    for (const work of pending) {
      // Unstarted work can take a fresh snapshot. Never replay an already dispatched tool call to a new audience.
      if (work.status === 'queued' && work.historyIds === null && permitted(work, true)) {
        db.prepare('UPDATE chat_runs SET audienceVersion=? WHERE id=?').run(store.room(roomId).audienceVersion, work.id)
      } else {
        stop(work)
      }
    }
    store.notifyRoom(roomId)
    queueMicrotask(pump)
  }

  function control(userId: string, id: string, action: 'stop' | 'retry', clientRequestId?: string) {
    return store.write(() => {
      const work = job(id)
      if (work.requesterId !== userId) throw new UserError('只能管理本人发起的任务', 403)
      const { room, seat, sharedFrom, members } = store.access(work.roomId, userId)
      const reply = store.message(room.id, work.replyId, seat.startSeq)
      if (action === 'stop') {
        stop(work)
        queueMicrotask(pump)
        return store.message(room.id, reply.id, seat.startSeq)
      }
      const result = store.command(userId, 'retry', { clientRequestId: clientRequestId ?? id, id }, () => {
        if (reply.status === 'streaming') throw new UserError('请先停止本次回复', 409)
        const source = store.message(room.id, work.sourceId, sharedFrom)
        if (!members.some(m => m.participantId === work.agentId)) throw new UserError('助手已退出会话', 403)
        return enqueue(room, source, store.available(work.agentId), id)
      })
      return store.message(room.id, result, seat.startSeq)
    })
  }

  function permitted(work: Job, refreshing = false) {
    try {
      const access = store.access(work.roomId, work.requesterId)
      if (!refreshing && access.room.audienceVersion !== work.audienceVersion) return false
      if (!access.members.some(m => m.kind === 'agent' && m.participantId === work.agentId)) return false
      if (work.agentId === 'agent:ops' && access.room.kind !== 'ops') return false
      if (work.agentId === 'agent:events' && !services.community) return false
      if (!['agent:ops', 'agent:events'].includes(work.agentId)) store.user(work.agentId.slice('agent:'.length))
      const source = store.message(work.roomId, work.sourceId, access.sharedFrom)
      if (source.sender.id !== work.requesterId || source.sender.kind !== 'human') return false
      return { ...access, source }
    } catch (error) {
      if (error instanceof UserError) return false
      throw error
    }
  }

  function valid(run: Run) {
    if (closed || !active.has(run.id)) return false
    const work = job(run.id)
    if (work.claim !== claim || work.status !== 'running' || run.conversationId !== work.roomId ||
        work.agentId !== run.agent.id || work.requesterId !== run.requester.id ||
        work.sourceId !== run.source.id || work.audienceVersion !== run.audienceVersion) return false
    const access = permitted(work)
    return !!access && access.user.role === run.requester.role && run.scope === scope(access.room)
  }

  function scope(room: Room): Run['scope'] {
    if (room.kind === 'ops') return 'ops'
    return room.kind === 'group' || room.kind === 'direct' ? 'group' : 'private'
  }

  function history(work: Job, source: Message, room: Room, from: number) {
    if (work.historyIds) {
      const ids: string[] = JSON.parse(work.historyIds)
      return ids.map(id => store.message(work.roomId, id, from))
    }
    let start = from
    if (room.kind === 'group') {
      // Each assistant has a separate progress marker per audience, independent of read receipts.
      const previous = db.prepare(`SELECT max(m.seq) AS seq FROM chat_runs r JOIN chat_messages m ON m.id=r.sourceId
        WHERE r.roomId=? AND r.agentId=? AND r.audienceVersion=? AND r.status='sent' AND m.seq<?`)
        .get(work.roomId, work.agentId, work.audienceVersion, source.seq)
      start = Math.max(from, Number(previous?.seq ?? 0) + 1)
    }
    const recent = store.list(work.roomId, start, source.seq, 48)
    const selected: Message[] = []
    let budget = 24000
    for (const message of recent.reverse()) {
      if (message.status !== 'sent') continue
      budget -= JSON.stringify(message).length
      if (budget < 0) break
      selected.unshift(message)
    }
    if (source.replyTo && !selected.some(m => m.id === source.replyTo)) {
      const reference = store.message(work.roomId, source.replyTo, from)
      if (reference.status === 'sent') selected.unshift(reference)
    }
    return selected
  }

  function take(): Run | undefined | null {
    const work = db.prepare(`SELECT * FROM chat_runs q WHERE status='queued' AND NOT EXISTS (
      SELECT 1 FROM chat_runs r WHERE r.roomId=q.roomId AND r.agentId=q.agentId AND r.status='running'
    ) ORDER BY rowid LIMIT 1`).get() as Job | undefined
    if (!work) return
    const access = permitted(work)
    if (!access) {
      stop(work)
      return null
    }
    const { room, source, sharedFrom } = access
    const messages = history(work, source, room, sharedFrom)
    if (work.historyIds === null && store.message(work.roomId, work.replyId, sharedFrom).text) {
      store.revise(work.roomId, work.replyId, 'streaming', '')
    }
    db.prepare("UPDATE chat_runs SET status='running',claim=?,historyIds=? WHERE id=?")
      .run(claim, JSON.stringify(messages.map(m => m.id)), work.id)
    return {
      id: work.id, conversationId: work.roomId, requester: { ...access.user }, source,
      agent: store.participant(work.agentId), scope: scope(room), history: messages,
      audienceVersion: work.audienceVersion,
    }
  }

  function publish(run: Run, status: 'streaming' | 'sent' | 'failed', text: string) {
    if (closed || !active.has(run.id)) return
    store.write(() => {
      const work = job(run.id)
      if (work.claim !== claim || work.status !== 'running') return
      if (!valid(run)) {
        stop(work)
        queueMicrotask(pump)
        return
      }
      const reply = store.message(work.roomId, work.replyId, 1)
      if (status === 'streaming' && reply.text.startsWith(text)) return
      if (status === 'failed' && reply.text) text = reply.text + '\n\n' + text
      if (status !== 'streaming') db.prepare('UPDATE chat_runs SET status=? WHERE id=?').run(status, work.id)
      store.revise(work.roomId, work.replyId, status, text)
    })
  }

  async function execute(run: Run, signal: AbortSignal) {
    try {
      const text = await services.respond(run, partial => publish(run, 'streaming', partial), signal)
      publish(run, 'sent', text)
    } catch (error) {
      publish(run, 'failed', failure(error))
    } finally {
      active.delete(run.id)
      queueMicrotask(pump)
    }
  }

  function pump() {
    if (closed) return
    for (const [id, controller] of active) {
      const work = job(id)
      if (work.status !== 'running' || work.claim !== claim || !permitted(work)) {
        if (work.claim === claim) store.write(() => stop(work))
        active.delete(id)
        controller.abort()
      }
    }
    while (!closed && active.size < concurrency) {
      const run = store.write(take)
      if (run === null) continue
      if (!run) break
      const controller = new AbortController()
      active.set(run.id, controller)
      void execute(run, controller.signal)
    }
  }

  function close() {
    closed = true
    for (const controller of active.values()) controller.abort()
    active.clear()
  }

  return { enqueue, control, audienceChanged, valid, pump, close }
}
