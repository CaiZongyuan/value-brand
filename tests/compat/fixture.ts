import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { jsonPost, type User } from '../../packages/contracts/index.ts'
import type { App } from '../../packages/contracts/server.ts'

export async function login(app: App, email: string) {
  const res = await app.request('/api/login', jsonPost({ email, password: '123qwe' }))
  assert.equal(res.status, 200, email)
  const { user, token } = await res.json() as { user: User; token: string }
  const cookie = res.headers.getSetCookie()[0].split(';')[0]
  return { user, cookie, authorization: 'Bearer ' + token }
}

export async function sessions(app: App) {
  const alice = await login(app, 'user1@example.test')
  const bob = await login(app, 'user2@example.test')
  const admin = await login(app, 'admin@example.test')
  const revoked = await login(app, alice.user.email)
  const logout = await app.request('/api/logout', {
    method: 'POST', headers: { authorization: revoked.authorization },
  })
  assert.equal(logout.status, 200)
  return { alice, bob, admin, revoked }
}

export type Sessions = Awaited<ReturnType<typeof sessions>>

// Use Hono's migrated tables in a new instance. All rows are synthetic and precede the freeze.
export function seed(db: DatabaseSync, accounts: Sessions) {
  const { alice, bob, admin } = accounts
  db.exec('BEGIN')
  const change = db.prepare('INSERT INTO auth_changes (user_id, seq, kind, key) VALUES (?, ?, ?, ?)')
  change.run(alice.user.id, 1, 'removed', 'trip')
  change.run(alice.user.id, 3, 'conversation', 'trip')
  change.run(alice.user.id, 4, 'read', 'other')
  change.run(alice.user.id, 5, 'conversation', 'trip')
  for (let seq = 6; seq <= 2006; seq++) change.run(alice.user.id, seq, 'read', 'thread')
  for (let seq = 2007; seq <= 2107; seq++) change.run(alice.user.id, seq, 'conversation', 'room-' + seq)
  change.run(bob.user.id, 2, 'conversation', 'bob-only')
  change.run(bob.user.id, 2500, 'removed', 'past')
  change.run(bob.user.id, 3000, 'read', 'trip')

  const room = db.prepare(`INSERT INTO chat_rooms (id, kind, title, ownerId, updatedAt, lastSeq, closed)
    VALUES (?, ?, '', ?, 1700000000000, ?, ?)`)
  const seat = db.prepare(`INSERT INTO chat_members (roomId, participantId, kind, startSeq, endSeq, readSeq)
    VALUES (?, ?, 'human', ?, ?, 0)`)
  room.run('trip', 'group', alice.user.id, 4, 0)
  seat.run('trip', alice.user.id, 1, null)
  seat.run('trip', bob.user.id, 1, 1)
  seat.run('trip', bob.user.id, 3, null)
  room.run('past', 'group', alice.user.id, 1, 0)
  seat.run('past', alice.user.id, 1, null)
  seat.run('past', bob.user.id, 1, 1)
  room.run('closed', 'group', alice.user.id, 0, 1)
  room.run('main', 'main', alice.user.id, 2, 0)
  seat.run('main', alice.user.id, 1, null)
  room.run('ops', 'ops', admin.user.id, 0, 0)
  seat.run('ops', admin.user.id, 1, null)
  room.run('former-ops', 'ops', bob.user.id, 0, 0)
  seat.run('former-ops', bob.user.id, 1, null)

  const message = db.prepare(`INSERT INTO chat_messages (id, conversationId, seq, senderId, sender,
    createdAt, text, status, mentions, attachments, replyTo, clientId, voiceCall)
    VALUES (?, ?, ?, ?, ?, 1700000000000, ?, 'sent', ?, ?, ?, ?, ?)`)
  const sender = ({ id, name }: User) => JSON.stringify({ id, kind: 'human', name })
  const fromBob = sender(bob.user)
  const fromAlice = sender(alice.user)
  message.run('old', 'trip', 1, bob.user.id, fromBob, '入群前的记录', '[]', '[]', null, 'send:old', 0)
  message.run('left', 'past', 1, bob.user.id, fromBob, '已退出', '[]', '[]', null, 'send:left', 0)
  message.run('a', 'trip', 2, alice.user.id, fromAlice, '京都五天', '[]', '[]', null, 'send:same', 0)
  message.run('b', 'trip', 3, bob.user.id, fromBob, '京都五天', '[]', '[]', null, 'send:same', 0)
  const files = [{ id: 'file', name: '行程.txt', size: 16, mime: 'text/plain' }]
  message.run('c', 'trip', 4, alice.user.id, fromAlice, '带上这份', JSON.stringify([bob.user.id]),
    JSON.stringify(files), 'b', 'send:reply', 0)
  message.run('d', 'main', 1, alice.user.id, fromAlice, '五天要带什么', '[]', '[]', null, 'send:voice', 1)
  message.run('app', 'main', 2, alice.user.id, fromAlice, '做一个记账本', '[]', '[]', null, 'send:local', 0)
  db.prepare("UPDATE chat_messages SET localApp=1 WHERE id='app'").run()
  db.prepare('INSERT INTO chat_execution (sourceId, deviceId, allowHandoff) VALUES (?, ?, ?)').run('d', 'phone', 0)
  db.exec('COMMIT')
}
