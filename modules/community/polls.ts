import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { User } from '../../packages/contracts/index.ts'
import type { Poll, PollDraft, PollSpec } from '../../packages/contracts/polls.ts'
import { UserError, type App, type AppEnv, type Run, type Services } from '../../packages/contracts/server.ts'
import { requireChange, write } from './database.ts'

const id = z.string().trim().min(1).max(128)
export const pollSpec = z.strictObject({
  question: z.string().trim().min(1).max(120),
  options: z.array(z.string().trim().min(1).max(60)).min(2).max(10),
  minutes: z.int().min(1).max(10080),
  eventId: id.optional(),
})
const publish = pollSpec.extend({ roomId: id, draftId: id.optional(), clientRequestId: id })
const vote = z.strictObject({ choice: z.int().nonnegative(), version: z.int().nonnegative(), clientRequestId: id })

type Row = Omit<PollSpec, 'options' | 'eventId'> & {
  id: string; roomId: string; creatorId: string; messageSeq: number; messageId: string
  eventId: string | null; options: string; closesAt: number; closedAt: number | null
}

function validateOptions({ options }: PollSpec) {
  if (new Set(options.map(option => option.normalize('NFKC').toLowerCase())).size !== options.length) {
    throw new UserError('投票选项不能重复。')
  }
}

export function draftPoll(services: Services, run: Run, spec: PollSpec) {
  validateOptions(spec)
  const owner = run.requester.id
  const contents = JSON.stringify(spec)
  return write(services.db, () => {
    const created = services.db.prepare(`INSERT OR IGNORE INTO community_poll_drafts
      (id, owner, runId, spec, createdAt) VALUES (?,?,?,?,?)`).run(randomUUID(), owner, run.id, contents, Date.now())
    if (created.changes) services.notify(owner, 'poll', run.conversationId)
    return { saved: true, status: '等待管理员选择群聊并确认发布' }
  })
}

export function mountPolls(app: App, services: Services, current: (c: Context<AppEnv>, admin?: boolean) => User,
  read: <T>(c: Context<AppEnv>, schema: z.ZodType<T>) => Promise<T>) {
  const { db } = services
  db.exec(`
    CREATE TABLE IF NOT EXISTS community_poll_drafts (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, runId TEXT NOT NULL, spec TEXT NOT NULL,
      createdAt INTEGER NOT NULL, dismissed INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,runId,spec)
    );
    CREATE TABLE IF NOT EXISTS community_polls (
      id TEXT PRIMARY KEY, roomId TEXT NOT NULL, messageSeq INTEGER NOT NULL, messageId TEXT NOT NULL UNIQUE,
      creatorId TEXT NOT NULL, requestId TEXT NOT NULL, request TEXT NOT NULL, eventId TEXT,
      question TEXT NOT NULL, options TEXT NOT NULL, minutes INTEGER NOT NULL,
      closesAt INTEGER NOT NULL, closedAt INTEGER, wakeAt INTEGER, UNIQUE(creatorId,requestId)
    );
    CREATE INDEX IF NOT EXISTS community_poll_room ON community_polls(roomId,messageSeq);
    CREATE INDEX IF NOT EXISTS community_poll_event ON community_polls(eventId) WHERE eventId IS NOT NULL;
    CREATE INDEX IF NOT EXISTS community_poll_wake ON community_polls(wakeAt) WHERE wakeAt IS NOT NULL;
    CREATE TABLE IF NOT EXISTS community_votes (
      pollId TEXT NOT NULL REFERENCES community_polls(id), userId TEXT NOT NULL,
      choice INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(pollId,userId)
    );
    CREATE TABLE IF NOT EXISTS community_vote_receipts (
      pollId TEXT NOT NULL REFERENCES community_polls(id), userId TEXT NOT NULL,
      requestId TEXT NOT NULL, choice INTEGER NOT NULL, version INTEGER NOT NULL,
      PRIMARY KEY(pollId,userId,requestId)
    );
  `)

  // Persist the next notification with the ballot. A burst of votes needs only one sync per reader.
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const nextWake = db.prepare('SELECT min(wakeAt) AS at FROM community_polls WHERE wakeAt IS NOT NULL')
  function schedule() {
    if (stopped) return
    clearTimeout(timer)
    const next = nextWake.get()?.at
    if (typeof next === 'number') timer = setTimeout(flush, Math.max(0, next - Date.now())).unref()
  }
  function notifyReaders(poll: Row) {
    for (const [userId, start] of services.chat.groupReaders(poll.roomId)) {
      if (start <= poll.messageSeq) services.notify(userId, 'poll', poll.roomId)
    }
  }
  function flush() {
    if (stopped) return
    try {
      write(db, () => {
        const now = Date.now()
        const due = db.prepare(`UPDATE community_polls SET
          closedAt=CASE WHEN closesAt<=? THEN closesAt END,
          wakeAt=CASE WHEN closesAt>? THEN closesAt END WHERE wakeAt<=? RETURNING *`).all(now, now, now) as Row[]
        for (const poll of due) notifyReaders(poll)
      })
      schedule()
    } catch {
      // The savepoint kept the pending wake. Back off if the database was busy.
      timer = setTimeout(flush, 1000).unref()
    }
  }
  schedule()

  function visibleFrom(roomId: string, user: User) {
    const start = services.chat.groupReaders(roomId).get(user.id)
    if (!start) throw new UserError('请先加入该群聊。', 403)
    return start
  }
  function getPoll(pollId: string, user: User) {
    const row = db.prepare('SELECT * FROM community_polls WHERE id=?').get(pollId) as Row | undefined
    if (!row || visibleFrom(row.roomId, user) > row.messageSeq) throw new UserError('投票不可用。', 404)
    return row
  }
  function eligible(row: Row, userId: string) {
    if (row.eventId === null) return true
    return !!db.prepare('SELECT 1 FROM community_checkins WHERE eventId=? AND userId=?').get(row.eventId, userId)
  }
  const totals = db.prepare('SELECT choice, count(*) AS n FROM community_votes WHERE pollId=? GROUP BY choice')
  const mine = db.prepare('SELECT choice,version FROM community_votes WHERE pollId=? AND userId=?')
  function project(row: Row, user: User): Poll {
    const options: string[] = JSON.parse(row.options)
    const counts = options.map(() => 0)
    for (const entry of totals.all(row.id)) counts[Number(entry.choice)] = Number(entry.n)
    const personal = mine.get(row.id, user.id)
    const closed = row.closedAt !== null || Date.now() >= row.closesAt
    return {
      id: row.id, question: row.question, minutes: row.minutes, options, counts, closed,
      roomId: row.roomId, messageId: row.messageId, creatorId: row.creatorId,
      ...(row.eventId && { eventId: row.eventId }), closesAt: row.closedAt ?? row.closesAt,
      canClose: !closed && row.creatorId === user.id && user.role === 'admin', eligible: eligible(row, user.id),
      myChoice: personal ? Number(personal.choice) : null, myVersion: Number(personal?.version ?? 0),
    }
  }
  const limit = bodyLimit({ maxSize: 16 * 1024 })
  app.get('/api/community/admin/poll-drafts', c => {
    const owner = current(c, true).id
    const rows = db.prepare(`SELECT id, spec, createdAt FROM community_poll_drafts
      WHERE owner=? AND dismissed=0 ORDER BY createdAt DESC LIMIT 20`).all(owner)
    return c.json(rows.map<PollDraft>(row => ({ ...JSON.parse(String(row.spec)), id: row.id, createdAt: row.createdAt })))
  })
  function dismiss(draftId: string, owner: string) {
    const result = db.prepare(`UPDATE community_poll_drafts SET dismissed=1
      WHERE id=? AND owner=? AND dismissed=0`).run(draftId, owner)
    requireChange(result.changes)
    services.notify(owner, 'poll', draftId)
  }
  app.post('/api/community/admin/poll-drafts/:id/discard', c => {
    const user = current(c, true)
    write(db, () => dismiss(c.req.param('id'), user.id))
    return c.json({ ok: true })
  })
  app.get('/api/community/polls', c => {
    const user = current(c)
    const eventId = c.req.query('eventId')
    if (eventId) {
      const rows = db.prepare('SELECT * FROM community_polls WHERE eventId=? ORDER BY closesAt DESC').all(eventId) as Row[]
      const permitted = rows.filter(row => {
        const start = services.chat.groupReaders(row.roomId).get(user.id)
        return start !== undefined && start <= row.messageSeq && eligible(row, user.id)
      })
      return c.json(permitted.map(row => project(row, user)))
    }
    const roomId = c.req.query('roomId') ?? ''
    const start = visibleFrom(roomId, user)
    const rows = db.prepare(`SELECT * FROM community_polls WHERE roomId=? AND messageSeq>=?
      ORDER BY messageSeq DESC`).all(roomId, start) as Row[]
    return c.json(rows.map(row => project(row, user)))
  })
  app.post('/api/community/admin/polls', limit, async c => {
    const input = await read(c, publish)
    const actor = current(c, true)
    const { roomId, question, options, minutes, eventId, draftId, clientRequestId } = input
    validateOptions(input)
    const result = write(db, () => {
      const start = visibleFrom(roomId, actor)
      const content = JSON.stringify(input)
      const previous = db.prepare('SELECT * FROM community_polls WHERE creatorId=? AND requestId=?')
        .get(actor.id, clientRequestId) as (Row & { request: string }) | undefined
      if (previous) {
        if (previous.request !== content || previous.messageSeq < start) throw new UserError('投票请求已变化。', 409)
        return project(previous, actor)
      }
      if (eventId && !db.prepare('SELECT 1 FROM community_events WHERE id=?').get(eventId)) {
        throw new UserError('活动不存在。', 404)
      }
      if (draftId) dismiss(draftId, actor.id)
      const pollId = randomUUID()
      const message = services.chat.post(roomId, { id: actor.id, kind: 'human', name: actor.name },
        '投票 · ' + question, 'poll:' + pollId)
      const closesAt = Date.now() + minutes * 60000
      db.prepare(`INSERT INTO community_polls
        (id,roomId,messageSeq,messageId,creatorId,requestId,request,eventId,question,options,minutes,closesAt,wakeAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(pollId, roomId, message.seq, message.id, actor.id,
        clientRequestId, content, eventId ?? null, question, JSON.stringify(options), minutes, closesAt, closesAt)
      return project(getPoll(pollId, actor), actor)
    })
    schedule()
    return c.json(result)
  })
  app.post('/api/community/polls/:id/votes', limit, async c => {
    const { choice, version, clientRequestId } = await read(c, vote)
    const user = current(c)
    const result = write(db, () => {
      const row = getPoll(c.req.param('id'), user)
      if (!eligible(row, user.id)) throw new UserError('请先完成活动签到。', 403)
      const key = [row.id, user.id, clientRequestId]
      const receipt = db.prepare(`SELECT choice,version FROM community_vote_receipts
        WHERE pollId=? AND userId=? AND requestId=?`).get(...key)
      if (receipt) {
        if (receipt.choice !== choice || receipt.version !== version) throw new UserError('投票请求已变化。', 409)
        return project(row, user)
      }
      const now = Date.now()
      if (row.closedAt !== null || now >= row.closesAt) throw new UserError('投票已结束。', 409)
      if (choice >= JSON.parse(row.options).length) throw new UserError('请选择有效选项。')
      const previous = mine.get(row.id, user.id)
      if ((previous?.version ?? 0) !== version) throw new UserError('选择已更新，请刷新后再提交。', 409)
      db.prepare(`INSERT INTO community_votes VALUES (?,?,?,?) ON CONFLICT(pollId,userId)
        DO UPDATE SET choice=excluded.choice,version=excluded.version`).run(row.id, user.id, choice, version + 1)
      db.prepare('INSERT INTO community_vote_receipts VALUES (?,?,?,?,?)').run(...key, choice, version)
      db.prepare('UPDATE community_polls SET wakeAt=min(wakeAt,?) WHERE id=?').run(now + 180, row.id)
      return project(row, user)
    })
    schedule()
    return c.json(result)
  })
  app.post('/api/community/admin/polls/:id/close', c => {
    const actor = current(c, true)
    const result = write(db, () => {
      const row = getPoll(c.req.param('id'), actor)
      if (row.creatorId !== actor.id) throw new UserError('仅发起人可结束投票。', 403)
      if (row.closedAt === null) {
        row.closedAt = Math.min(Date.now(), row.closesAt)
        db.prepare('UPDATE community_polls SET closedAt=?, wakeAt=NULL WHERE id=?').run(row.closedAt, row.id)
        notifyReaders(row)
      }
      return project(row, actor)
    })
    schedule()
    return c.json(result)
  })
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
