import { z } from 'zod'
import type { User } from '../../packages/contracts/index.ts'
import { UserError, type Services } from '../../packages/contracts/server.ts'
import { memberFor, person, requireChange, write } from './database.ts'
import type { Share, Ticket } from './model.ts'

const attachment = z.object({ id: z.string().min(1), name: z.string(), mime: z.string(), size: z.int().nonnegative() })
export const handoffSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9-]{16,64}$/),
  advisorId: z.string().min(1),
  confirmed: z.literal(true),
  summary: z.string().trim().min(1).max(1200),
  quotes: z.array(z.string().min(1).max(2000)).max(8),
  attachments: z.array(attachment).max(5),
})

export function tickets(services: Services, user: User, admin: boolean): Ticket[] {
  const users = new Map(services.users().map(account => [account.id, person(account)]))
  const rows = services.db.prepare(`SELECT id, memberId, advisorId, share, createdAt, roomId, status, version,
    CASE WHEN ?=1 THEN draft END AS draft,
    CASE WHEN ?=1 THEN (SELECT text FROM community_replies r WHERE r.requestId=t.id AND r.sentAt IS NULL) END AS pendingReply
    FROM community_requests t
    WHERE roomId IS NOT NULL AND ${admin ? 'advisorId' : 'memberId'}=? ORDER BY createdAt DESC`).all(Number(admin), Number(admin), user.id)
  return rows.map(row => ({
    ...JSON.parse(String(row.share)) as Share,
    id: String(row.id), createdAt: Number(row.createdAt), roomId: String(row.roomId),
    member: users.get(String(row.memberId)) ?? { id: String(row.memberId), name: '已停用的会员' },
    advisor: users.get(String(row.advisorId)) ?? { id: String(row.advisorId), name: '已停用的顾问' },
    status: row.status as Ticket['status'], version: Number(row.version),
    ...(row.draft ? { draft: String(row.draft) } : {}),
    ...(row.pendingReply ? { pendingReply: String(row.pendingReply) } : {}),
  }))
}

export function submit(services: Services, user: User, input: z.infer<typeof handoffSchema>) {
  const { db, chat, files, notify } = services
  const { id, advisorId, summary, quotes, attachments } = input
  const share = JSON.stringify({ summary, quotes, attachments })
  const prior = db.prepare('SELECT * FROM community_requests WHERE id=?').get(id)
  if (prior) {
    if (prior.memberId !== user.id || prior.advisorId !== advisorId || prior.share !== share) {
      throw new UserError('转交内容已变化，请重新预览。', 409)
    }
    if (prior.roomId) return { id, roomId: String(prior.roomId) }
  }
  if (memberFor(db, user, services.users()).advisor?.id !== advisorId) {
    throw new UserError('专属顾问已变更，请重新确认收件人。', 409)
  }
  const verified = attachments.length ? files.verify(user, attachments) : []
  if (verified.length !== attachments.length || verified.some((item, i) => {
    const requested = attachments[i]
    return item.id !== requested.id || item.name !== requested.name || item.size !== requested.size || item.mime !== requested.mime
  })) throw new UserError('附件已变更，请重新选择。', 409)
  const text = ['服务请求', summary, ...quotes.map(quote => '引用：' + quote)].join('\n\n')
  if (text.length > 4000) throw new UserError('转交内容较长，请精简摘要或减少引用。')

  // Chat owns its transaction. Persist consent first and reuse its message key after an interrupted send.
  if (!prior) db.prepare(`INSERT INTO community_requests (id, memberId, advisorId, share, createdAt)
    VALUES (?, ?, ?, ?, ?)`).run(id, user.id, advisorId, share, Date.now())
  const roomId = chat.direct(user, advisorId)
  chat.send(user, roomId, { clientMessageId: `community-${id}`, text, attachments: verified })
  write(db, () => {
    db.prepare('UPDATE community_requests SET roomId=? WHERE id=?').run(roomId, id)
    notify(advisorId, 'community', id)
    notify(user.id, 'community', id)
  })
  return { id, roomId }
}

function openTicket(services: Services, advisor: User, id: string, version: number) {
  const row = services.db.prepare(`SELECT * FROM community_requests WHERE id=? AND advisorId=? AND roomId IS NOT NULL`)
    .get(id, advisor.id)
  if (!row) throw new UserError('服务请求不可用。', 404)
  if (row.version !== version || row.status === '已办结') throw new UserError('请求进度已变化，请重新查看。', 409)
  if (!services.users().some(user => user.id === row.memberId)) throw new UserError('会员已停用。', 409)
  return { memberId: String(row.memberId), roomId: String(row.roomId) }
}

export function updateTicket(services: Services, advisor: User, id: string, version: number,
  update: { draft: string } | { status: '跟进中' | '已办结' }) {
  const { db, notify } = services
  write(db, () => {
    const ticket = openTicket(services, advisor, id, version)
    if (db.prepare('SELECT 1 FROM community_replies WHERE requestId=? AND version=?').get(id, version)) {
      throw new UserError('回复正在发送，请先核对会话。', 409)
    }
    if ('draft' in update) {
      db.prepare('UPDATE community_requests SET draft=?, version=version+1 WHERE id=?').run(update.draft, id)
    } else {
      db.prepare(`UPDATE community_requests SET status=?, version=version+1,
        draft=CASE WHEN ?='已办结' THEN NULL ELSE draft END WHERE id=?`).run(update.status, update.status, id)
      notify(ticket.memberId, 'community', id)
    }
    notify(advisor.id, 'community', id)
  })
}

export function sendReply(services: Services, advisor: User, id: string, version: number, text: string) {
  const { db, chat, notify } = services
  const prior = db.prepare(`SELECT r.text, r.sentAt, t.roomId FROM community_replies r
    JOIN community_requests t ON t.id=r.requestId WHERE r.requestId=? AND r.version=? AND t.advisorId=?`)
    .get(id, version, advisor.id)
  if (prior && prior.text !== text) throw new UserError('该版本已确认其他回复，请核对会话。', 409)
  if (prior?.sentAt) return { roomId: String(prior.roomId) }
  const { roomId, memberId } = openTicket(services, advisor, id, version)
  if (!prior) db.prepare('INSERT INTO community_replies (requestId,version,text,confirmedAt) VALUES (?,?,?,?)')
    .run(id, version, text, Date.now())
  try {
    chat.send(advisor, roomId, { clientMessageId: `community-reply-${id}-${version}`, text })
  } catch (error) {
    if (!prior && error instanceof UserError) {
      db.prepare('DELETE FROM community_replies WHERE requestId=? AND version=? AND sentAt IS NULL').run(id, version)
    }
    throw error
  }
  write(db, () => {
    requireChange(db.prepare(`UPDATE community_requests SET status='跟进中', draft=NULL, version=version+1
      WHERE id=? AND version=?`).run(id, version).changes)
    db.prepare('UPDATE community_replies SET sentAt=? WHERE requestId=? AND version=?').run(Date.now(), id, version)
    notify(memberId, 'community', id)
    notify(advisor.id, 'community', id)
  })
  return { roomId }
}
