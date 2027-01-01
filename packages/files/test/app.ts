import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Attachment, User } from '../../contracts/index.ts'
import { type AppEnv, type Run, UserError } from '../../contracts/server.ts'
import { createFiles } from '../index.ts'

export const alice: User = { id: 'alice', name: '小夏', email: 'a@example.com', role: 'user' }
export const bob: User = { id: 'bob', name: '顾问', email: 'b@example.com', role: 'admin' }

export function run(attachments: Attachment[] = []): Run {
  return {
    id: 'run-1', requester: alice, conversationId: 'topic', scope: 'private', audienceVersion: 1, history: [],
    agent: { id: 'agent:alice', kind: 'agent', name: 'Vivian', ownerId: alice.id },
    source: {
      id: 'message', conversationId: 'topic', seq: 1, version: 1, createdAt: 1,
      sender: { id: alice.id, kind: 'human', name: alice.name },
      text: '请安排行程', status: 'sent', mentions: [], attachments,
    },
  }
}

// Also serves as the isolated Hono CLI entry point for the routes in this package.
export function fixture(db = new DatabaseSync(':memory:'), community = false) {
  const dir = mkdtempSync(join(tmpdir(), 'vivian-files-'))
  const app = new Hono<AppEnv>()
  app.onError((error, c) => {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status })
    return c.json({ error: 'unexpected' }, 500)
  })
  app.use('/api/*', async (c, next) => {
    const user = [alice, bob].find(u => u.id === c.req.header('x-user'))
    if (!user) throw new UserError('请登录。', 401)
    c.set('user', user)
    await next()
  })
  const services = { db, dir, community, chat: { valid: () => true } }
  const files = createFiles(app, services, 'standalone')
  files.start()
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_user (id TEXT PRIMARY KEY, name TEXT, email TEXT, role TEXT);
    INSERT OR IGNORE INTO auth_user VALUES ('alice', '小夏', 'a@example.com', 'user'),
      ('bob', '顾问', 'b@example.com', 'admin');
    CREATE TABLE IF NOT EXISTS chat_rooms (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, ownerId TEXT NOT NULL,
      uniqueKey TEXT UNIQUE, updatedAt INTEGER NOT NULL, audienceVersion INTEGER NOT NULL DEFAULT 1,
      lastSeq INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS chat_members (
      roomId TEXT NOT NULL REFERENCES chat_rooms, participantId TEXT NOT NULL, kind TEXT NOT NULL,
      startSeq INTEGER NOT NULL, endSeq INTEGER, readSeq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES chat_rooms, seq INTEGER NOT NULL,
      senderId TEXT NOT NULL, sender TEXT NOT NULL, createdAt INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      text TEXT NOT NULL, status TEXT NOT NULL, mentions TEXT NOT NULL, attachments TEXT NOT NULL,
      replyTo TEXT REFERENCES chat_messages, runId TEXT UNIQUE, clientId TEXT, fingerprint TEXT,
      voiceCall INTEGER NOT NULL DEFAULT 0, localApp INTEGER NOT NULL DEFAULT 0,
      UNIQUE(conversationId,seq), UNIQUE(conversationId,senderId,clientId)
    );
    CREATE TABLE IF NOT EXISTS attachment_access(attachment_id TEXT, user_id TEXT, room_id TEXT,
      PRIMARY KEY(attachment_id,user_id,room_id));
  `)

  function seedMessage(attachmentId: string, recipientId: string, roomId: string, options: {
    ownerId?: string; roomKind?: string; roomOwnerId?: string; seq?: number; startSeq?: number; lastSeq?: number
  } = {}) {
    const ownerId = options.ownerId ?? alice.id
    const roomKind = options.roomKind ?? 'group'
    const roomOwnerId = options.roomOwnerId ?? ownerId
    const seq = options.seq ?? 1
    const startSeq = options.startSeq ?? 1
    const lastSeq = options.lastSeq ?? seq
    db.prepare(`INSERT OR IGNORE INTO chat_rooms (id, kind, title, ownerId, updatedAt, lastSeq, closed)
      VALUES (?, ?, '', ?, 1, ?, 0)`).run(roomId, roomKind, roomOwnerId, lastSeq)
    db.prepare('UPDATE chat_rooms SET lastSeq = max(lastSeq, ?) WHERE id = ?').run(lastSeq, roomId)
    if (!db.prepare("SELECT 1 FROM chat_members WHERE roomId = ? AND participantId = ? AND endSeq IS NULL").get(roomId, recipientId)) {
      db.prepare("INSERT INTO chat_members (roomId, participantId, kind, startSeq, endSeq, readSeq) VALUES (?, ?, 'human', ?, NULL, 0)")
        .run(roomId, recipientId, startSeq)
    }
    db.prepare(`INSERT INTO chat_messages
      (id, conversationId, seq, senderId, sender, createdAt, text, status, mentions, attachments)
      VALUES (?, ?, ?, ?, '{}', 1, '', 'sent', '[]', ?)`)
      .run(`${roomId}:${seq}:${attachmentId}`, roomId, seq, ownerId, JSON.stringify([{ id: attachmentId }]))
  }

  function grant(attachmentId: string, recipientId: string, roomId: string, options?: Parameters<typeof seedMessage>[3]) {
    seedMessage(attachmentId, recipientId, roomId, options)
    db.prepare('INSERT OR IGNORE INTO attachment_access VALUES (?, ?, ?)').run(attachmentId, recipientId, roomId)
  }

  function get(path: string, user: User = alice) {
    return app.request(path, { headers: { 'x-user': user.id } })
  }
  function upload(name: string, data: BlobPart, user: User = alice) {
    const body = new FormData()
    body.set('file', new Blob([data]), name)
    return app.request('/api/files', { method: 'POST', body, headers: { 'x-user': user.id } })
  }
  function use(name: string, current = run()) {
    const tool = files.context(current).tools.find(t => t.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return (input: Record<string, unknown>, signal = new AbortController().signal) => tool.execute(input, signal)
  }
  function close() {
    files.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  return { db, dir, app, services, files, get, upload, use, grant, seedMessage, close }
}

function cli() {
  process.env.FILE_STORAGE = 'local'
  const f = fixture()
  process.once('exit', () => f.close())
  return f.app
}

export default import.meta.env?.VITEST ? undefined : cli()
