import { randomUUID } from 'node:crypto'
import type { Conversation, Message, Participant, RoomKind } from '../contracts/index.ts'
import { UserError } from '../contracts/server.ts'
import type { Store } from './store.ts'

export function topicHint(first?: Message) {
  const text = first?.text.trim().replace(/\s+/g, ' ') || first?.attachments?.[0]?.name || '新话题'
  return Array.from(text).slice(0, 24).join('')
}

type Invite = { memberIds: string[]; delegateId?: string; clientRequestId?: string }
type Create = Partial<Invite> & { kind: RoomKind; title?: string; peerId?: string; firstMessage?: string }
type Invitation = {
  id: string
  conversationId: string
  participantId: string
  recipientId: string | null
  actorId: string
  inviterId: string
  status: 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled'
  expiresAt: number
}
const invitationLifetime = 7 * 24 * 60 * 60 * 1000
const inbox = `FROM chat_rooms r JOIN chat_members m ON m.roomId=r.id
  WHERE m.participantId=? AND m.kind='human' AND m.endSeq IS NULL AND r.closed=0`
const unreadCount = `(SELECT count(*) FROM chat_messages
  WHERE conversationId=m.roomId AND seq>=m.startSeq AND seq>m.readSeq AND senderId<>m.participantId)`
const pendingInvite = `i.recipientId=? AND i.status='pending' AND i.expiresAt>? AND r.closed=0`
const pageSize = 12

export function createRooms(store: Store, audienceChanged: (roomId: string) => void) {
  const { db, services } = store

  function participants() {
    const roster = services.users().flatMap(user => [
      store.accountParticipant(user, 'human'), store.accountParticipant(user, 'agent'),
    ])
    if (services.community) roster.push(store.participant('agent:events'))
    return roster
  }

  function view(id: string, userId: string): Conversation {
    const { room, members, seat } = store.access(id, userId)
    const roster = members.map(m => store.participant(m.participantId))
    const last = store.list(id, seat.startSeq, room.lastSeq + 1, 1)[0]
    const unread = db.prepare(`SELECT ${unreadCount} AS count FROM chat_members m
      WHERE m.roomId=? AND m.participantId=? AND m.endSeq IS NULL`).get(id, userId)
    const peer = roster.find(member => member.id !== userId)
    let title = room.kind === 'main' || room.kind === 'direct' ? peer!.name : room.title
    if (room.kind === 'topic' && !title) {
      title = store.pendingTitles.get(id) ?? topicHint(room.lastSeq ? store.list(id, seat.startSeq, 2, 1)[0] : undefined)
    }
    return {
      id, kind: room.kind, title, ownerId: room.ownerId, members: roster, updatedAt: room.updatedAt,
      audienceVersion: room.kind === 'group' ? room.audienceVersion : undefined,
      unread: Number(unread?.count), preview: (last?.text || last?.attachments?.[0]?.name || '').slice(0, 120),
    }
  }

  function list(userId: string) {
    const user = store.user(userId)
    create(user.id, { kind: 'main' })
    const rows = db.prepare(`SELECT r.id ${inbox}
      AND (r.kind<>'ops' OR ?=1) ORDER BY r.updatedAt DESC,r.rowid DESC`)
      .all(user.id, Number(user.role === 'admin' && services.community))
    return rows.map(row => view(String(row.id), userId))
  }

  // Private assistant queries never create a main room, read message bodies or advance receipts.
  function myGroups(userId: string, { view, query = '', offset = 0 }: {
    view?: 'count' | 'list' | 'unread'; query?: string; offset?: number
  }) {
    const groups = `${inbox} AND r.kind='group' AND instr(lower(r.title),lower(?))>0`
    if (view === 'count') return db.prepare(`SELECT count(*) AS total ${groups}`).get(userId, query)
    const rows = db.prepare(`SELECT r.id,r.title,r.ownerId,${unreadCount} AS unread ${groups}
      ORDER BY r.updatedAt DESC,r.rowid DESC`).all(userId, query)
    const unread = rows.filter(row => Number(row.unread) > 0)
    const selected = view === 'unread' ? unread : rows
    return {
      total: rows.length, unreadGroups: unread.length,
      unreadMessages: unread.reduce((sum, row) => sum + Number(row.unread), 0),
      groups: selected.slice(offset, offset + pageSize).map(row => {
        const members = store.members(String(row.id))
        return {
          id: row.id, title: row.title, unread: row.unread, isOwner: row.ownerId === userId,
          memberCount: members.length, assistantCount: members.filter(m => m.kind === 'agent').length,
          hasMyAssistant: members.some(m => m.participantId === 'agent:' + userId),
        }
      }),
      nextOffset: offset + pageSize < selected.length ? offset + pageSize : undefined,
    }
  }

  function groupMembers(userId: string, { groupId, kind, offset = 0 }: {
    groupId: string; kind?: 'human' | 'agent'; offset?: number
  }) {
    const room = db.prepare(`SELECT r.title,r.ownerId ${inbox} AND r.kind='group' AND r.id=?`).get(userId, groupId)
    if (!room) throw new UserError('请选择已加入的群聊', 403)
    const selected = store.members(groupId).filter(member => !kind || member.kind === kind)
    return {
      title: room.title, total: selected.length,
      members: selected.slice(offset, offset + pageSize).map(({ participantId, kind }) => ({
        name: store.participant(participantId).name, kind, isOwner: participantId === room.ownerId,
        isMe: participantId === userId, isMyAssistant: participantId === 'agent:' + userId,
      })),
      nextOffset: offset + pageSize < selected.length ? offset + pageSize : undefined,
    }
  }

  function join(roomId: string, participant: Participant) {
    const last = store.room(roomId).lastSeq
    db.prepare('INSERT INTO chat_members(roomId,participantId,kind,startSeq,readSeq) VALUES (?,?,?,?,?)')
      .run(roomId, participant.id, participant.kind, last + 1, last)
  }

  function inviter(userId: string, delegateId?: string) {
    if (delegateId && delegateId !== 'agent:' + userId) throw new UserError('只能委托自己的个人助手', 403)
    return store.participant(delegateId ?? userId)
  }

  function create(userId: string, body: Create): string {
    return store.command(userId, 'create', body, () => {
      const user = store.user(userId)
      const { kind } = body
      const actor = inviter(userId, body.delegateId)
      if (kind !== 'group' && (body.memberIds?.length || body.delegateId || body.firstMessage)) {
        throw new UserError('只有群聊可以指定邀请名单和首条消息')
      }
      let key: string | null = null
      let peer: Participant | undefined
      if (kind === 'main' || kind === 'topic') {
        peer = store.participant('agent:' + userId)
        if (kind === 'main') key = 'main:' + userId
      } else if (kind === 'ops') {
        if (user.role !== 'admin' || !services.community) throw new UserError('无权使用运营助手', 403)
        peer = store.participant('agent:ops')
        key = 'ops:' + userId
      } else if (kind === 'direct') {
        if (!body.peerId || body.peerId === userId) throw new UserError('请选择联系人')
        if (body.peerId === 'agent:' + userId) return create(userId, { kind: 'main' })
        peer = store.available(body.peerId)
        if (peer.kind !== 'human' && peer.id !== 'agent:events') throw new UserError('无权私聊该助手', 403)
        key = 'direct:' + JSON.stringify([userId, peer.id].sort())
      }
      if (key) {
        const existing = db.prepare('SELECT id FROM chat_rooms WHERE uniqueKey=?').get(key)
        if (existing) return String(existing.id)
      }
      const roomId = randomUUID()
      const title = kind === 'ops' ? '运营助手' : body.title?.trim() || (kind === 'topic' ? '' : kind === 'group' ? '新群聊' : '新话题')
      db.prepare('INSERT INTO chat_rooms(id,kind,title,ownerId,uniqueKey,updatedAt) VALUES (?,?,?,?,?,?)')
        .run(roomId, kind, title, userId, key, Date.now())
      join(roomId, store.participant(userId))
      if (peer) join(roomId, peer)
      if (kind === 'group') {
        // The authenticated, previewed creation command authorizes the owner's assistant to join and post.
        if (actor.kind === 'agent') join(roomId, actor)
        inviteMembers(roomId, userId, actor, body.memberIds ?? [])
        if (body.firstMessage?.trim()) store.append(roomId, actor, { text: body.firstMessage })
      }
      store.notifyRoom(roomId)
      return roomId
    })
  }

  function alert(invitation: Invitation) {
    const recipients = new Set([invitation.actorId, invitation.recipientId])
    for (const userId of recipients) {
      if (userId) services.notify(userId, 'invitation', invitation.id)
    }
  }

  function expire() {
    const rows = db.prepare(`UPDATE chat_invitations SET status='expired'
      WHERE status='pending' AND expiresAt<=? RETURNING *`).all(Date.now()) as Invitation[]
    rows.forEach(alert)
  }

  function inviteMembers(roomId: string, userId: string, actor: Participant, ids: string[]) {
    const { room, members } = store.access(roomId, userId)
    if (room.kind !== 'group') throw new UserError('只能邀请加入群聊')
    const active = new Set(members.map(member => member.participantId))
    if (!active.has(actor.id)) throw new UserError('受托助手尚未加入该群', 403)
    expire()
    for (const id of new Set(ids)) {
      if (active.has(id)) continue
      const target = store.available(id)
      if (target.id === 'agent:ops') throw new UserError('运营助手仅限管理面板使用', 403)
      const automatic = target.id === 'agent:events'
      const recipient = target.kind === 'human' ? target.id : target.ownerId
      const invitation = db.prepare(`INSERT INTO chat_invitations
        (id,conversationId,participantId,recipientId,inviter,inviterId,actorId,status,expiresAt)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`)
        .get(randomUUID(), roomId, id, recipient ?? null, actor.name, actor.id, userId,
          automatic ? 'accepted' : 'pending', Date.now() + invitationLifetime) as Invitation | undefined
      if (!invitation) continue
      alert(invitation)
      if (automatic) {
        join(roomId, target)
        audienceChanged(roomId)
      }
    }
    return roomId
  }

  function invite(roomId: string, userId: string, body: Invite) {
    store.command(userId, 'invite:' + roomId, body, () =>
      inviteMembers(roomId, userId, inviter(userId, body.delegateId), body.memberIds))
    return view(roomId, userId)
  }

  function activeAssistantInvites(userId: string) {
    // An assistant may be the only invitee. Its owner need not have access to the room.
    const rows = db.prepare(`SELECT i.id,i.conversationId FROM chat_invitations i
      JOIN chat_members m ON m.roomId=i.conversationId AND m.participantId=i.participantId AND m.endSeq IS NULL
      WHERE i.recipientId=? AND i.participantId=? AND i.status='accepted' ORDER BY i.rowid`)
      .all(userId, 'agent:' + userId)
    return new Map(rows.map(row => [String(row.conversationId), String(row.id)]))
  }

  function withdrawAssistant(inviteId: string, userId: string) {
    const invite = db.prepare('SELECT * FROM chat_invitations WHERE id=?').get(inviteId) as Invitation | undefined
    if (!invite || invite.recipientId !== userId || invite.participantId !== 'agent:' + userId) {
      throw new UserError('无权处理该邀请', 403)
    }
    if (activeAssistantInvites(userId).get(invite.conversationId) !== inviteId) {
      throw new UserError('助手已离群或重新加入，请刷新邀请记录', 409)
    }
    return remove(invite.conversationId, userId, invite.participantId)
  }

  function invitations(userId: string, all: boolean) {
    expire()
    const rows = db.prepare(`SELECT i.id,i.conversationId,r.title,i.participantId,i.inviter,i.inviterId,i.status,
        i.expiresAt,CASE WHEN i.inviterId<>i.actorId THEN i.actorId END AS onBehalfOf
      FROM chat_invitations i JOIN chat_rooms r ON r.id=i.conversationId
      WHERE (${pendingInvite}) OR (?=1 AND (i.recipientId=? OR i.actorId=?))
      ORDER BY i.rowid DESC`).all(userId, Date.now(), Number(all), userId, userId)
    if (!all) return rows
    const active = activeAssistantInvites(userId)
    return rows.map(row => row.participantId === 'agent:' + userId && row.status === 'accepted'
      ? Object.assign(row, { assistantActive: active.get(String(row.conversationId)) === row.id }) : row)
  }

  function pendingInvitations(userId: string, offset = 0) {
    // Filter by time without running expire(), which writes statuses and sends notifications.
    const rows = db.prepare(`SELECT r.title,i.inviter,i.participantId,i.expiresAt
      FROM chat_invitations i JOIN chat_rooms r ON r.id=i.conversationId
      WHERE ${pendingInvite} ORDER BY i.rowid DESC`).all(userId, Date.now())
    return {
      total: rows.length,
      invitations: rows.slice(offset, offset + pageSize).map(row => ({
        title: row.title, inviter: row.inviter, recipient: row.participantId === userId ? 'me' : 'my_assistant',
        expiresAt: new Date(Number(row.expiresAt)).toISOString(),
      })),
      nextOffset: offset + pageSize < rows.length ? offset + pageSize : undefined,
    }
  }

  function decide(id: string, userId: string, status: 'accepted' | 'declined' | 'cancelled') {
    expire()
    const invitation = db.prepare('SELECT * FROM chat_invitations WHERE id=?').get(id) as Invitation | undefined
    if (!invitation) throw new UserError('邀请不存在', 404)
    const actor = status === 'cancelled' ? invitation.actorId : invitation.recipientId
    if (actor !== userId) throw new UserError('无权处理该邀请', 403)
    if (invitation.status === 'expired') return { status: 'expired' }
    if (invitation.status !== 'pending' && invitation.status !== status) throw new UserError('邀请已处理或撤销', 409)
    const roomId = invitation.conversationId
    if (invitation.status === 'pending') {
      db.prepare('UPDATE chat_invitations SET status=? WHERE id=?').run(status, id)
      if (status === 'accepted') {
        join(roomId, store.participant(invitation.participantId))
        audienceChanged(roomId)
      }
      alert(invitation)
    }
    return { status, conversationId: roomId }
  }

  function notifyRemoval(roomId: string, participantId: string) {
    if (!participantId.startsWith('agent:')) return services.notify(participantId, 'removed', roomId)
    const invitation = db.prepare(`SELECT id,recipientId FROM chat_invitations
      WHERE conversationId=? AND participantId=? AND status='accepted' ORDER BY rowid DESC LIMIT 1`)
      .get(roomId, participantId)
    if (invitation?.recipientId) services.notify(String(invitation.recipientId), 'invitation', String(invitation.id))
  }

  function removeMember(roomId: string, userId: string, participantId: string, audienceVersion?: number) {
    return remove(roomId, userId, participantId, { audienceVersion })
  }

  function remove(roomId: string, userId: string, participantId: string, memberRequest?: { audienceVersion?: number }) {
    const ownAssistant = participantId === 'agent:' + userId
    // Only a verified invitation can withdraw an assistant outside the group. Legacy member requests still need a seat.
    const room = ownAssistant && !memberRequest ? store.room(roomId) : store.access(roomId, userId).room
    if (room.kind !== 'group') throw new UserError('只能退出群聊')
    if (!ownAssistant && userId !== room.ownerId && participantId !== userId) throw new UserError('无权移除成员', 403)
    if (participantId === room.ownerId) throw new UserError('群主请使用关闭群聊', 409)
    const audienceVersion = memberRequest?.audienceVersion
    if (audienceVersion !== undefined && audienceVersion !== room.audienceVersion) {
      throw new UserError('群成员已变化，请刷新成员列表后重新确认', 409)
    }
    if (memberRequest && audienceVersion === undefined && db.prepare(
      'SELECT 1 FROM chat_members WHERE roomId=? AND participantId IN (?,?) AND endSeq IS NOT NULL LIMIT 1',
    ).get(roomId, userId, participantId)) {
      throw new UserError(ownAssistant
        ? '成员已重新加入，请在新版客户端刷新成员列表后重试，或从邀请记录撤回助手'
        : '成员已重新加入，请在新版客户端刷新成员列表后重试', 409)
    }
    const result = db.prepare('UPDATE chat_members SET endSeq=? WHERE roomId=? AND participantId=? AND endSeq IS NULL')
      .run(room.lastSeq, roomId, participantId)
    if (!result.changes) throw new UserError('成员已不在群中', 409)
    db.prepare('DELETE FROM attachment_access WHERE room_id=? AND user_id=?').run(roomId, participantId)
    const cancelled = db.prepare(`UPDATE chat_invitations SET status='cancelled'
      WHERE conversationId=? AND status='pending' AND (actorId=? OR inviterId=?) RETURNING *`)
      .all(roomId, participantId, participantId) as Invitation[]
    cancelled.forEach(alert)
    notifyRemoval(roomId, participantId)
    audienceChanged(roomId)
    return { ok: true }
  }

  function closeGroup(roomId: string, userId: string) {
    const { room, members } = store.access(roomId, userId)
    if (room.kind !== 'group' || room.ownerId !== userId) throw new UserError('仅群主可关闭群聊', 403)
    db.prepare('UPDATE chat_rooms SET closed=1 WHERE id=?').run(roomId)
    db.prepare('UPDATE chat_members SET endSeq=? WHERE roomId=? AND endSeq IS NULL').run(room.lastSeq, roomId)
    db.prepare('DELETE FROM attachment_access WHERE room_id=?').run(roomId)
    const cancelled = db.prepare(`UPDATE chat_invitations SET status='cancelled'
      WHERE conversationId=? AND status='pending' RETURNING *`).all(roomId) as Invitation[]
    cancelled.forEach(alert)
    for (const member of members) notifyRemoval(roomId, member.participantId)
    audienceChanged(roomId)
    return { ok: true }
  }

  return {
    participants, view, list, create, invite, invitations, decide, withdrawAssistant, remove: removeMember, closeGroup,
    myGroups, groupMembers, pendingInvitations,
  }
}
