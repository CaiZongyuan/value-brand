// Build value-brand-control, then run pnpm exec tsx tests/compat/message-http.ts.
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { jsonPost, type Attachment, type Conversation, type Message, type SyncPage } from '../../packages/contracts/index.ts'
import type { App, AppEnv } from '../../packages/contracts/server.ts'
import { login, sessions, type Sessions } from './fixture.ts'

Object.assign(process.env, {
  NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost', TRUSTED_ORIGINS: '',
  MODEL_GATEWAY: 'mock', FILE_STORAGE: 'local',
  MODULES: 'community', VALUE_BRAND_PRODUCT: 'vivian', VALUE_BRAND_NEUTTS: '0', VALUE_BRAND_SPACE_WRITER: 'hono',
})
for (const key of ['FIOLY_FCM_CREDENTIALS', 'FIOLY_APNS_CREDENTIALS', 'CENTRIFUGO_API_KEY', 'MCP_URL',
  'AUTH_BOOTSTRAP_FILE', 'BETTER_AUTH_SECRET', 'CENTRIFUGO_TOKEN_SECRET']) {
  delete process.env[key]
}
const binary = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
const executable = resolve(process.env.VALUE_BRAND_SPACE_BINARY || join('target', 'debug', binary))
const rooms = '/api/conversations'
type Principal = Sessions['alice']

function client(server: string | App, actor: Principal, cookie = false) {
  return async function request<T = Message>(route: string, body?: object, status = 200, expected = actor.user.id) {
    const headers = new Headers({ 'X-Expected-User': expected, 'content-type': 'application/json' })
    if (cookie) headers.set('cookie', actor.cookie)
    else headers.set('authorization', actor.authorization)
    const init = { ...(body && jsonPost(body)), headers, signal: AbortSignal.timeout(10_000) }
    const res = typeof server === 'string' ? await fetch(server + route, init) : await server.request(route, init)
    assert.equal(res.status, status, (body ? 'POST ' : 'GET ') + route)
    if (typeof server === 'string') assert.equal(res.headers.get('cache-control'), 'no-store')
    return (res.status === 204 ? null : await res.json()) as T
  }
}

async function rust<T>(file: string, test: (server: string) => Promise<T>) {
  const child = spawn(executable, ['--serve', file, '127.0.0.1:0'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  try {
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(15_000) })
    const first = await Promise.race([ready, closed])
    assert.equal(typeof first[0], 'string', 'instance exited before listening')
    const { address } = JSON.parse(first[0])
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    return await test('http://' + address)
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}

async function seed(dir: string) {
  const { Hono } = await import('hono')
  const { mountMobilePush } = await import('../../packages/auth/mobile-push.ts')
  const { createApplication } = await import('../../apps/server/application.ts')
  const { app, services, close } = await createApplication(dir, false)
  try {
    const { alice, bob, admin, revoked } = await sessions(app)
    const desktop = await login(app, alice.user.email)
    const owner = client(app, alice)
    const guest = client(app, bob)
    const group = await owner<Conversation>(rooms, { kind: 'group', title: '看展', memberIds: [bob.user.id, 'agent:events'] })
    const path = rooms + '/' + group.id
    const messages = path + '/messages'
    const accept = async () => {
      const [invite] = await guest<{ id: string }[]>('/api/invitations')
      await guest('/api/invitations/' + invite.id, { accept: true })
    }
    await accept()
    const original = { clientMessageId: 'past', text: '旧成员区间' }
    const old = await guest(messages, original)
    await guest(path + '/leave', {})
    await owner(messages, { clientMessageId: 'gap', text: '退群期间' })
    await owner(path + '/invite', { memberIds: [bob.user.id, admin.user.id] })
    await accept()
    const posted = services.chat.post(group.id, { kind: 'agent', id: 'agent:events', name: '活动助手' }, '已发群公告', 'notice')
    const prior = { clientMessageId: 'node', text: '三点后', mentions: [bob.user.id, bob.user.id] }
    const sent = await owner(messages, prior)
    const mainCommand = { kind: 'main', clientRequestId: 'main' }
    const main = await owner<Conversation>(rooms, mainCommand)
    const participants = await owner('/api/participants')
    const inbox = await guest<Conversation[]>(rooms)
    const visible = await guest<Message[]>(messages)
    const upload = new FormData()
    upload.append('file', new File(['gallery'], '预约.txt', { type: 'text/plain' }))
    const result = await app.request('/api/files', { method: 'POST', body: upload, headers: { authorization: alice.authorization } })
    assert.equal(result.status, 200)
    const file = await result.json() as Attachment
    const { db } = services
    // Install the actual optional mobile schema. Closing Hono discards its TEMP triggers.
    mountMobilePush(new Hono<AppEnv>(), db, { android: async () => 'sent' })!.close()
    db.prepare("INSERT INTO mobile_push_targets SELECT id,?,'android',?,?,'zh-CN' FROM auth_session WHERE userId=?")
      .run(randomUUID(), randomUUID(), randomUUID(), bob.user.id)
    // Exercise the previous schema first even after the Hono migration lands.
    const inlineApps = !!db.prepare("SELECT 1 FROM pragma_table_info('chat_messages') WHERE name='localApp'").get()
    if (inlineApps) {
      db.exec('ALTER TABLE chat_messages DROP COLUMN localApp')
    }
    return { alice, desktop, bob, admin, revoked, original, old, posted, prior, sent, path, messages, main, mainCommand,
      participants, inbox, visible, file, inlineApps }
  } finally {
    await close()
  }
}

async function exercise(dir: string) {
  // Exit the old service before starting any Rust writer, retaining its logins via IPC.
  type Fixture = Awaited<ReturnType<typeof seed>>
  const setup = fork(import.meta.filename, ['--seed', dir], { execArgv: ['--import', 'tsx'] })
  let fixture: Fixture | undefined
  setup.on('message', input => { fixture = input as Fixture })
  assert.equal((await once(setup, 'exit'))[0], 0)
  assert.ok(fixture)
  const data = fixture
  const { alice, desktop, bob, admin, revoked, original, old, posted, prior, sent, path, messages, main, file } = data
  const database = join(dir, 'app.sqlite')
  const mainPath = rooms + '/' + main.id + '/messages'
  const local = { text: '制作旅行记账本', clientMessageId: 'local' }
  const create = { kind: 'direct', peerId: bob.user.id, clientRequestId: 'direct', title: ' 朋友 ' }
  const draft = { text: '共三人 🖼', clientMessageId: 'same', replyTo: sent.id, mentions: [bob.user.id, bob.user.id],
    attachments: [{ ...file, name: '改名', mime: 'text/html', size: 999 }] }
  const db = new DatabaseSync(database)
  db.exec('PRAGMA busy_timeout=5000')
  let direct: Conversation
  let message: Message
  let directMessage: Message
  const directDraft = { text: '共三人 🖼', clientMessageId: 'same' }
  try {
    const state = () => db.prepare('SELECT (SELECT count(*) FROM auth_changes) AS changes, '
      + '(SELECT count(*) FROM chat_messages) AS messages, (SELECT sum(lastSeq) FROM chat_rooms) AS seq, '
      + '(SELECT count(*) FROM attachment_access) AS grants, (SELECT due_at FROM files_attachments WHERE id=?) AS due').get(file.id)
    const result = await rust(database, async server => {
      const owner = client(server, alice)
      const other = client(server, desktop, true)
      const guest = client(server, bob)
      const pending = client(server, admin)
      await client(server, revoked)(rooms, undefined, 401)
      await guest(messages, undefined, 401, alice.user.id)
      assert.deepEqual(await owner('/api/participants'), data.participants)
      assert.deepEqual(await guest(rooms), data.inbox)
      assert.deepEqual(await owner(rooms, data.mainCommand), main)
      assert.deepEqual(await guest(messages), data.visible)
      assert.deepEqual(await guest(messages + '?q=' + encodeURIComponent('退群')), [])
      assert.deepEqual(await guest(messages + '?after=0&limit=1'), [posted])
      assert.deepEqual(await guest(messages + '?before=5&limit=1'), [sent])
      await guest(messages + '?limit=501', undefined, 400)
      const before = state()
      await pending(messages, undefined, 403)
      await pending(messages, prior, 403)
      await pending(path + '/read', {}, 403)
      await pending(mainPath, undefined, 403)
      await guest(messages, original, 403)
      await guest(messages, { ...original, text: '另一个值' }, 403)
      await guest(path + '/message-receipt', { clientMessageId: 'past' }, 204)
      await owner(messages, { ...draft, replyTo: old.id }, 403)
      await owner(messages, { ...draft, mentions: [admin.user.id] }, 403)
      await owner(messages, { ...draft, mentions: ['agent:events'] }, 503)
      await owner(messages, { ...draft, replyTo: posted.id }, 503)
      await owner(messages, { ...draft, attachments: [file, file] }, 404)
      await guest(messages, draft, 404)
      await owner(mainPath, local, 503)
      await owner(messages + '?localApp=1', local, 403)
      await owner(messages + '?localApp=0', local, 400)
      await owner(mainPath + '?localApp=1', local, 503)
      assert.deepEqual(await other(messages, prior), sent)
      assert.deepEqual(state(), before)
      const a = await owner<SyncPage>('/api/sync')
      const b = await guest<SyncPage>('/api/sync')
      db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON auth_outbox BEGIN SELECT RAISE(ABORT,'outbox'); END")
      await owner(messages, draft, 500)
      await guest(path + '/read', {}, 500)
      assert.deepEqual(state(), before)
      assert.deepEqual(await guest(rooms), data.inbox)
      db.exec('DROP TRIGGER fail_outbox')
      db.exec("CREATE TRIGGER fail_push BEFORE INSERT ON mobile_push_pending BEGIN SELECT RAISE(ABORT,'push'); END")
      await owner(messages, draft, 500)
      assert.deepEqual(state(), before)
      db.exec('DROP TRIGGER fail_push')
      const [message, replay] = await Promise.all([owner(messages, draft), other(messages, draft)])
      assert.deepEqual(message, replay)
      assert.deepEqual(message.attachments, [file])
      assert.deepEqual(message.mentions, [bob.user.id])
      assert.equal(message.replyTo, sent.id)
      assert.equal(message.seq, sent.seq + 1)
      assert.equal(state()!.due, null)
      assert.equal(db.prepare('SELECT seq FROM mobile_push_pending').get()?.seq, message.seq)
      assert.deepEqual(db.prepare('SELECT user_id FROM attachment_access WHERE attachment_id=?').all(file.id)
        .map(row => row.user_id).sort(), [alice.user.id, bob.user.id].sort())
      await other(messages, { ...draft, attachments: [file] }, 409)
      assert.deepEqual(await other(path + '/message-receipt', { clientMessageId: 'same' }), message)
      await guest(path + '/message-receipt', { clientMessageId: 'same' }, 204)
      await guest(path + '/read', { seq: 9999 })
      await guest(path + '/read', { seq: 1 })
      const since = '/api/sync?after='
      const ownerPage = await owner<SyncPage>(since + a.cursor)
      const guestPage = await guest<SyncPage>(since + b.cursor)
      assert.deepEqual(ownerPage.changes.map(c => c.kind), ['conversation'])
      assert.deepEqual(guestPage.changes.map(c => c.kind), ['conversation', 'read'])
      assert.equal((await guest<Conversation[]>(rooms)).find(r => r.id === message.conversationId)?.unread, 0)
      const direct = await owner<Conversation>(rooms, create)
      assert.deepEqual(await other(rooms, create), direct)
      assert.equal((await guest<Conversation>(rooms, { ...create, peerId: alice.user.id })).id, direct.id)
      await owner(rooms, { ...create, peerId: admin.user.id }, 409)
      const route = rooms + '/' + direct.id + '/messages'
      await pending(route, undefined, 403)
      await guest(route, { ...directDraft, replyTo: sent.id }, 403)
      const directMessage = await owner(route, { ...directDraft, sender: admin.user, runId: 'fake' })
      assert.equal(directMessage.sender.id, alice.user.id)
      assert.equal(directMessage.runId, undefined)
      assert.equal(directMessage.seq, 1)
      assert.deepEqual(await guest(route), [directMessage])
      assert.equal((await guest(route, directDraft)).seq, 2)
      return { direct, message, directMessage }
    })
    direct = result.direct
    message = result.message
    directMessage = result.directMessage
    db.exec('ALTER TABLE chat_messages ADD COLUMN localApp INTEGER NOT NULL DEFAULT 0')
    await rust(database, async server => {
      const login = await fetch(server + '/api/login', jsonPost({ email: alice.user.email, password: '123qwe' }))
      assert.equal(login.status, 200)
      const { token, user } = await login.json()
      assert.equal(user.id, alice.user.id)
      const owner = client(server, { user, authorization: 'Bearer ' + token, cookie: '' })
      assert.deepEqual(await owner(messages, draft), message)
      const localRoute = mainPath + '?localApp=1'
      for (const extra of [{ mentions: [alice.user.id] }, { replyTo: sent.id }, { voiceCall: true },
        { attachments: [file] }, { execution: { deviceId: 'phone', allowHandoff: true } }]) {
        await owner(localRoute, { ...local, ...extra }, 400)
      }
      const saved = await owner<Message & { localApp: boolean }>(localRoute, local)
      assert.equal(saved.localApp, true)
      assert.deepEqual(await owner(localRoute, local), saved)
      assert.deepEqual(await owner(mainPath), [saved])
      assert.deepEqual(await owner(rooms + '/' + main.id + '/message-receipt', { clientMessageId: 'local' }), saved)
      await owner(mainPath, local, 409)
      const topic = await owner<Conversation>(rooms, { kind: 'topic', clientRequestId: 'topic' })
      assert.equal(topic.title, '新话题')
      const topicRoute = rooms + '/' + topic.id + '/messages?localApp=1'
      await client(server, bob)(topicRoute, local, 403)
      assert.equal((await owner(topicRoute, local)).seq, 1)
      assert.equal((await owner<Conversation[]>(rooms)).find(room => room.id === topic.id)?.title, local.text)
      const expected = createHash('sha256').update(JSON.stringify({ ...local, mentions: [], attachments: [], localApp: true })).digest('hex')
      assert.equal(db.prepare('SELECT fingerprint FROM chat_messages WHERE id=?').get(saved.id)?.fingerprint, expected)
      assert.equal(db.prepare('SELECT count(*) AS n FROM chat_runs').get()?.n, 0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM agent_model_calls').get()?.n, 0)
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    })
  } finally {
    db.close()
  }

  const { createApplication } = await import('../../apps/server/application.ts')
  const rollback = await createApplication(dir, false)
  try {
    const owner = client(rollback.app, alice)
    assert.equal((await owner<Conversation>(rooms, create)).id, direct.id)
    assert.deepEqual(await owner(rooms + '/' + direct.id + '/messages', directDraft), directMessage)
    assert.deepEqual(await owner(messages, draft), message)
    if (data.inlineApps) {
      const [saved] = await owner<Message[]>(mainPath)
      assert.deepEqual(await owner(mainPath + '?localApp=1', local), saved)
    }
    const download = () => rollback.app.request('/api/files/' + file.id, { headers: { authorization: bob.authorization } })
    assert.equal(await (await download()).text(), 'gallery')
    await owner(path + '/remove', { participantId: bob.user.id }, 409)
    const currentGroup = data.inbox.find(room => room.kind === 'group' && rooms + '/' + room.id === path)
    assert.ok(currentGroup?.audienceVersion)
    await owner(path + '/remove', { participantId: bob.user.id, audienceVersion: currentGroup.audienceVersion })
    assert.equal((await download()).status, 404)
  } finally {
    await rollback.close()
  }
  await rust(database, async server => {
    const guest = client(server, bob)
    await guest(messages, undefined, 403)
    await guest(messages, prior, 403)
    await guest(path + '/message-receipt', { clientMessageId: 'same' }, 403)
    assert.ok((await guest<Conversation[]>(rooms)).every(r => r.id !== message.conversationId))
    assert.deepEqual((await client(server, alice)<Message[]>(messages)).at(-1), message)
  })
}

if (process.argv[2] === '--seed') {
  process.send!(await seed(process.argv[3]))
} else {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'message-http-'))
  try {
    await exercise(dir.path)
    console.log('Hono stopped → Axum HTTP → restart → Hono → Axum HTTP passed for direct and group messages, attachments and receipts.')
  } finally {
    dir.remove()
  }
}
