import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ContextChange, ContextPolicy } from '../contracts/agent.ts'
import { replyBody } from '../contracts/reply.ts'
import type { Draft, Message, Participant, RoomKind, User } from '../contracts/index.ts'
import { UserError, type Services } from '../contracts/server.ts'

export type Room = {
  id: string
  kind: RoomKind
  title: string
  ownerId: string
  updatedAt: number
  audienceVersion: number
  lastSeq: number
}
export type Seat = { participantId: string; startSeq: number; readSeq: number; kind: Participant['kind'] }

export const defaultContext: ContextPolicy = { historyLimit: 48, memoryEnabled: true, afterSeq: 0, version: 0 }

type StoredMessage = Omit<Message, 'sender' | 'attachments' | 'mentions' | 'runId' | 'replyTo' | 'toolSteps' | 'execution' | 'voiceCall' | 'localApp'> & {
  voiceCall: number
  localApp: number
  sender: string
  attachments: string
  mentions: string
  runId: string | null
  replyTo: string | null
  toolSteps: string
  deviceId: string | null
  allowHandoff: number | null
}

// Source and regenerated replies share the target locked by the original send.
const selectMessage = `SELECT m.*, target.deviceId, target.allowHandoff, (
  SELECT json_group_array(json_object('name',s.name,'status',s.status) ORDER BY s.rowid)
  FROM chat_tool_steps s WHERE s.runId=m.runId
) AS toolSteps FROM chat_messages m LEFT JOIN chat_execution target
  ON target.sourceId=CASE WHEN m.runId IS NULL THEN m.id ELSE m.replyTo END`

function decode(row: StoredMessage): Message {
  const attachments = JSON.parse(row.attachments)
  return {
    id: row.id, conversationId: row.conversationId, seq: row.seq, version: row.version,
    createdAt: row.createdAt, text: row.runId ? replyBody(row.text) : row.text, status: row.status,
    sender: JSON.parse(row.sender), mentions: JSON.parse(row.mentions),
    ...(row.runId && { runId: row.runId }),
    ...(row.voiceCall && { voiceCall: true as const }),
    ...(row.localApp && { localApp: true as const }),
    ...(row.deviceId && { execution: { deviceId: row.deviceId, allowHandoff: !!row.allowHandoff } }),
    ...(row.replyTo && { replyTo: row.replyTo }),
    ...(attachments.length && { attachments }),
    ...(row.toolSteps !== '[]' && { toolSteps: JSON.parse(row.toolSteps) }),
  }
}

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class Store {
  readonly db: DatabaseSync
  readonly services: Services
  readonly pendingTitles = new Map<string, string>()

  constructor(services: Services) {
    this.services = services
    this.db = services.db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_rooms (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, ownerId TEXT NOT NULL,
        uniqueKey TEXT UNIQUE, updatedAt INTEGER NOT NULL, audienceVersion INTEGER NOT NULL DEFAULT 1,
        lastSeq INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS chat_context (
        roomId TEXT PRIMARY KEY REFERENCES chat_rooms, historyLimit INTEGER NOT NULL,
        memoryEnabled INTEGER NOT NULL, afterSeq INTEGER NOT NULL, version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_members (
        roomId TEXT NOT NULL REFERENCES chat_rooms, participantId TEXT NOT NULL, kind TEXT NOT NULL,
        startSeq INTEGER NOT NULL, endSeq INTEGER, readSeq INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chat_active ON chat_members(roomId,participantId) WHERE endSeq IS NULL;
      CREATE INDEX IF NOT EXISTS chat_inbox ON chat_members(participantId) WHERE endSeq IS NULL;
      CREATE TABLE IF NOT EXISTS chat_invitations (
        id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES chat_rooms, participantId TEXT NOT NULL,
        recipientId TEXT, inviter TEXT NOT NULL, inviterId TEXT NOT NULL, actorId TEXT NOT NULL,
        status TEXT NOT NULL, expiresAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chat_pending ON chat_invitations(conversationId,participantId)
        WHERE status='pending';
      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES chat_rooms, seq INTEGER NOT NULL,
        senderId TEXT NOT NULL, sender TEXT NOT NULL, createdAt INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL, status TEXT NOT NULL, mentions TEXT NOT NULL, attachments TEXT NOT NULL,
        replyTo TEXT REFERENCES chat_messages, runId TEXT UNIQUE, clientId TEXT, fingerprint TEXT, voiceCall INTEGER NOT NULL DEFAULT 0,
        localApp INTEGER NOT NULL DEFAULT 0,
        UNIQUE(conversationId,seq), UNIQUE(conversationId,senderId,clientId)
      );
      CREATE TABLE IF NOT EXISTS chat_execution (
        sourceId TEXT PRIMARY KEY REFERENCES chat_messages, deviceId TEXT NOT NULL, allowHandoff INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_access (
        attachment_id TEXT, user_id TEXT, room_id TEXT, PRIMARY KEY(attachment_id,user_id,room_id)
      );
      CREATE TABLE IF NOT EXISTS chat_runs (
        id TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES chat_rooms, requesterId TEXT NOT NULL,
        agentId TEXT NOT NULL, sourceId TEXT NOT NULL REFERENCES chat_messages,
        replyId TEXT NOT NULL UNIQUE REFERENCES chat_messages, audienceVersion INTEGER NOT NULL,
        status TEXT NOT NULL, retryOf TEXT REFERENCES chat_runs, historyIds TEXT, claim TEXT, contextPolicy TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chat_wake ON chat_runs(sourceId,agentId) WHERE retryOf IS NULL;
      CREATE INDEX IF NOT EXISTS chat_queue ON chat_runs(status,roomId,agentId);
      CREATE TABLE IF NOT EXISTS chat_tool_steps (
        runId TEXT NOT NULL REFERENCES chat_runs, taskId INTEGER NOT NULL, name TEXT NOT NULL,
        status TEXT NOT NULL, PRIMARY KEY(runId,taskId)
      );
      CREATE TABLE IF NOT EXISTS chat_group_proposals (
        id TEXT PRIMARY KEY REFERENCES chat_runs, roomId TEXT NOT NULL REFERENCES chat_rooms, ownerId TEXT NOT NULL,
        title TEXT NOT NULL, members TEXT NOT NULL, firstMessage TEXT NOT NULL, expiresAt INTEGER NOT NULL,
        status TEXT NOT NULL, groupId TEXT REFERENCES chat_rooms
      );
      CREATE INDEX IF NOT EXISTS chat_proposals_by_room ON chat_group_proposals(roomId,ownerId);
      CREATE TABLE IF NOT EXISTS chat_collaborations (
        rootId TEXT PRIMARY KEY REFERENCES chat_runs,
        summaryId TEXT NOT NULL UNIQUE REFERENCES chat_runs,
        CHECK (rootId <> summaryId)
      );
      CREATE TABLE IF NOT EXISTS chat_commands (
        actorId TEXT NOT NULL, action TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL,
        resultId TEXT NOT NULL, PRIMARY KEY(actorId,action,requestId)
      );
    `)
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chat_messages') WHERE name='voiceCall'").get()) {
      this.db.exec('ALTER TABLE chat_messages ADD COLUMN voiceCall INTEGER NOT NULL DEFAULT 0')
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chat_messages') WHERE name='localApp'").get()) {
      this.db.exec('ALTER TABLE chat_messages ADD COLUMN localApp INTEGER NOT NULL DEFAULT 0')
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chat_runs') WHERE name='contextPolicy'").get()) {
      this.db.exec('ALTER TABLE chat_runs ADD COLUMN contextPolicy TEXT')
    }
  }

  // A post from another module can be part of its enclosing business transaction.
  write<T>(operation: () => T): T {
    this.db.exec('SAVEPOINT chat_write')
    try {
      const result = operation()
      this.db.exec('RELEASE chat_write')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO chat_write; RELEASE chat_write')
      throw error
    }
  }

  command<T extends { clientRequestId?: string }>(actorId: string, action: string, body: T, apply: () => string): string {
    if (!body.clientRequestId) return apply()
    const key = [actorId, action, body.clientRequestId]
    const hash = fingerprint(body)
    const existing = this.db.prepare(`SELECT fingerprint,resultId FROM chat_commands
      WHERE actorId=? AND action=? AND requestId=?`).get(...key)
    if (existing) {
      if (existing.fingerprint !== hash) throw new UserError('请求 ID 已用于另一项操作', 409)
      return String(existing.resultId)
    }
    const result = apply()
    this.db.prepare('INSERT INTO chat_commands VALUES (?,?,?,?,?)').run(...key, hash, result)
    return result
  }

  user(id: string): User {
    const user = this.services.users().find(user => user.id === id)
    if (!user) throw new UserError('账号已失效', 403)
    return user
  }

  accountParticipant(user: User, kind: Participant['kind']): Participant {
    if (kind === 'human') return { id: user.id, kind, name: user.name }
    return { id: 'agent:' + user.id, kind, name: this.services.personal.profile(user).assistant, ownerId: user.id }
  }

  participant(id: string): Participant {
    if (id === 'agent:ops') return { id, kind: 'agent', name: '运营助手' }
    if (id === 'agent:events') return { id, kind: 'agent', name: '活动助手' }
    if (id.startsWith('agent:')) {
      return this.accountParticipant(this.user(id.slice('agent:'.length)), 'agent')
    }
    return this.accountParticipant(this.user(id), 'human')
  }

  available(id: string): Participant {
    if (id === 'agent:events' && !this.services.community) throw new UserError('活动助手已停用', 403)
    return this.participant(id)
  }

  room(id: string): Room {
    const room = this.db.prepare('SELECT * FROM chat_rooms WHERE id=? AND closed=0').get(id) as Room | undefined
    if (!room) throw new UserError('会话不存在或已关闭', 404)
    return room
  }

  members(roomId: string): Seat[] {
    return this.db.prepare(`SELECT participantId,kind,startSeq,readSeq FROM chat_members
      WHERE roomId=? AND endSeq IS NULL ORDER BY rowid`).all(roomId) as Seat[]
  }

  access(roomId: string, userId: string) {
    const room = this.room(roomId)
    const user = this.user(userId)
    const members = this.members(roomId)
    const seat = members.find(m => m.participantId === userId && m.kind === 'human')
    if (!seat || (room.kind === 'ops' && (room.ownerId !== user.id || user.role !== 'admin' || !this.services.community))) {
      throw new UserError('无权访问该会话', 403)
    }
    return { room, user, members, seat, sharedFrom: Math.max(...members.map(m => m.startSeq)) }
  }

  contextPolicy(roomId: string): ContextPolicy {
    const row = this.db.prepare('SELECT historyLimit,memoryEnabled,afterSeq,version FROM chat_context WHERE roomId=?')
      .get(roomId) as (Omit<ContextPolicy, 'memoryEnabled'> & { memoryEnabled: number }) | undefined
    return row ? { ...row, memoryEnabled: !!row.memoryEnabled } : { ...defaultContext }
  }

  context(roomId: string, userId: string, change?: ContextChange): ContextPolicy {
    const { room, members } = this.access(roomId, userId)
    if ((room.kind !== 'main' && room.kind !== 'topic') || room.ownerId !== userId || members.length !== 2 ||
        !members.some(member => member.kind === 'agent' && member.participantId === 'agent:' + userId)) {
      throw new UserError('只能管理本人主对话或话题的上下文', 403)
    }
    const current = this.contextPolicy(roomId)
    if (!change) return current
    if (current.version !== change.version) throw new UserError('对话设置已更新，请刷新后重试', 409)
    const { historyLimit, memoryEnabled, boundary } = change
    let afterSeq = current.afterSeq
    if (boundary === 'restart') afterSeq = room.lastSeq
    if (boundary === 'restore') afterSeq = 0
    const version = current.version + 1
    this.db.prepare(`INSERT INTO chat_context(roomId,historyLimit,memoryEnabled,afterSeq,version) VALUES (?,?,?,?,?)
      ON CONFLICT(roomId) DO UPDATE SET historyLimit=excluded.historyLimit,memoryEnabled=excluded.memoryEnabled,
        afterSeq=excluded.afterSeq,version=excluded.version`).run(roomId, historyLimit, Number(memoryEnabled), afterSeq, version)
    this.services.notify(userId, 'context', roomId)
    return { historyLimit, memoryEnabled, afterSeq, version }
  }

  notifyRoom(roomId: string) {
    for (const member of this.members(roomId)) {
      if (member.kind === 'human') this.services.notify(member.participantId, 'conversation', roomId)
    }
  }

  message(roomId: string, id: string, from: number): Message {
    const row = this.db.prepare(selectMessage + ' WHERE conversationId=? AND id=? AND seq>=?')
      .get(roomId, id, from) as StoredMessage | undefined
    if (!row) throw new UserError('消息不存在或已超出可见范围', 403)
    return decode(row)
  }

  recentSent(roomId: string, from: number, before: number, limit: number): Message[] {
    const rows = this.db.prepare(`${selectMessage} WHERE conversationId=? AND seq>=? AND seq<?
      AND status='sent' ORDER BY seq DESC LIMIT ?`).all(roomId, from, before, limit) as StoredMessage[]
    return rows.map(decode)
  }

  list(roomId: string, from: number, before: number, limit = -1, query = '', forward = false): Message[] {
    const direction = forward ? 'ASC' : 'DESC'
    const rows = this.db.prepare(`${selectMessage} WHERE conversationId=? AND seq>=? AND seq<?
      AND instr(text,?)>0 ORDER BY seq ${direction} LIMIT ?`).all(roomId, from, before, query, limit) as StoredMessage[]
    return (forward ? rows : rows.reverse()).map(decode)
  }

  append(roomId: string, sender: Participant, draft: Omit<Draft, 'clientMessageId'>,
    options: { runId?: string; clientId?: string; fingerprint?: string; localApp?: boolean } = {}): Message {
    const now = Date.now()
    const updated = this.db.prepare('UPDATE chat_rooms SET lastSeq=lastSeq+1,updatedAt=? WHERE id=? RETURNING lastSeq')
      .get(now, roomId)!
    const id = randomUUID()
    this.db.prepare(`INSERT INTO chat_messages (id,conversationId,seq,senderId,sender,createdAt,text,status,
      mentions,attachments,replyTo,runId,clientId,fingerprint,voiceCall,localApp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, roomId, updated.lastSeq, sender.id, JSON.stringify(sender), now, draft.text,
        options.runId ? 'streaming' : 'sent', JSON.stringify(draft.mentions ?? []),
        JSON.stringify(draft.attachments ?? []), draft.replyTo ?? null, options.runId ?? null,
        options.clientId ?? null, options.fingerprint ?? null, Number(!!draft.voiceCall), Number(!!options.localApp))
    if (draft.execution) {
      this.db.prepare('INSERT INTO chat_execution (sourceId,deviceId,allowHandoff) VALUES (?,?,?)')
        .run(id, draft.execution.deviceId, Number(draft.execution.allowHandoff))
    }
    for (const attachment of draft.attachments ?? []) {
      this.db.prepare(`INSERT OR IGNORE INTO attachment_access(attachment_id,user_id,room_id)
        SELECT ?,participantId,roomId FROM chat_members WHERE roomId=? AND kind='human' AND endSeq IS NULL`)
        .run(attachment.id, roomId)
    }
    this.notifyRoom(roomId)
    return this.message(roomId, id, 1)
  }

  revise(roomId: string, id: string, status: Message['status'], text?: string) {
    if (status !== 'streaming') {
      this.db.prepare(`UPDATE chat_tool_steps SET status='failed' WHERE status='running'
        AND runId=(SELECT runId FROM chat_messages WHERE id=? AND conversationId=?)`).run(id, roomId)
    }
    this.db.prepare(`UPDATE chat_messages SET status=?,text=coalesce(?,text),version=version+1
      WHERE id=? AND conversationId=? AND status='streaming'`).run(status, text ?? null, id, roomId)
    this.db.prepare('UPDATE chat_rooms SET updatedAt=? WHERE id=?').run(Date.now(), roomId)
    this.notifyRoom(roomId)
  }
}
