// cargo build --locked -p value-brand-control, then pnpm exec tsx tests/compat/files-http.ts
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { Attachment } from '../../packages/contracts/index.ts'
import type { App } from '../../packages/contracts/server.ts'
import { detectType } from '../../packages/files/formats.ts'
import { digest } from '../../packages/files/storage.ts'
import { login, seed, sessions, type Sessions } from './fixture.ts'

Object.assign(process.env, {
  NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost', TRUSTED_ORIGINS: '',
  BETTER_AUTH_SECRET: randomBytes(40).toString('hex'), MODEL_GATEWAY: 'mock', FILE_STORAGE: 'local',
  MODULES: 'empty', VALUE_BRAND_NEUTTS: '0', VALUE_BRAND_SPACE_WRITER: 'hono',
})
for (const name of ['AUTH_BOOTSTRAP_FILE', 'CENTRIFUGO_TOKEN_SECRET', 'CENTRIFUGO_API_KEY',
  'FIOLY_FCM_CREDENTIALS', 'FIOLY_APNS_CREDENTIALS']) delete process.env[name]
const { createApplication } = await import('../../apps/server/application.ts')
const binary = resolve(process.env.VALUE_BRAND_SPACE_BINARY || join('target', 'debug',
  process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'))
const route = '/api/files'
const contents = 'abcdefgh'
const mib = 1024 * 1024

function form(name: string, bytes: BlobPart = contents) {
  const body = new FormData()
  body.set('file', new Blob([bytes], { type: 'text/html' }), name)
  return body
}

function box(kind: string, data: Buffer) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length + 8)
  header.write(kind, 4)
  return Buffer.concat([header, data])
}

function mp4(...handlers: string[]) {
  const tracks = handlers.map(kind => box('trak', box('mdia', box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(kind)])))))
  return Buffer.concat([box('ftyp', Buffer.from('mp42')), box('moov', Buffer.concat(tracks)), box('mdat', Buffer.alloc(16))])
}

async function share(app: App, accounts: Sessions, file: Attachment) {
  const result = await app.request('/api/conversations/trip/messages', {
    method: 'POST', headers: { authorization: accounts.alice.authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '', clientMessageId: randomUUID(), attachments: [file] }),
  })
  assert.equal(result.status, 200)
  assert.deepEqual((await result.json()).attachments, [file])
}

async function serve<T>(dir: string, check: (origin: string, db: DatabaseSync) => Promise<T>) {
  const path = join(dir, 'app.sqlite')
  const child = spawn(binary, ['--serve', path, '127.0.0.1:0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const closed = once(child, 'close')
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(() => { throw new Error('Axum exited during startup') }),
    ])
    const { address } = JSON.parse(line)
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    const db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout=5000')
    try { return await check('http://' + address, db) } finally { db.close() }
  } finally {
    child.kill()
    await closed
  }
}

async function exercise(dir: string) {
  const initial = await createApplication(dir, false)
  let accounts: Sessions
  let shared: Attachment
  let temporary: Sessions['alice']
  try {
    accounts = await sessions(initial.app)
    temporary = await login(initial.app, accounts.alice.user.email)
    seed(initial.services.db, accounts)
    const upload = await initial.app.request(route, {
      method: 'POST', headers: { cookie: accounts.alice.cookie }, body: form('行程 (1).txt'),
    })
    assert.equal(upload.status, 200)
    shared = await upload.json()
    await share(initial.app, accounts, shared)
  } finally { await initial.close() }

  const { alice, bob, admin, revoked } = accounts
  const owner = { cookie: alice.cookie }
  const member = { authorization: bob.authorization }
  const root = join(dir, 'files')
  const path = (id: string) => join(root, id)
  const staging = path('.staging')
  const abandoned = join(staging, 'abandoned.part')
  writeFileSync(abandoned, 'old')
  utimesSync(abandoned, 0, 0)
  const fixture = new DatabaseSync(join(dir, 'app.sqlite'))
  try {
    const insert = fixture.prepare("INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,state,due_at) " +
      "VALUES (?,?,'old.txt','text/plain',8,?,0,?,?,?)")
    for (const state of ['writing', 'deleting', 'ready']) {
      insert.run(state, alice.user.id, Buffer.alloc(0), 'local', state, 1)
      writeFileSync(path(state), contents)
    }
    insert.run('legacy', alice.user.id, Buffer.from(contents), 'sqlite', 'ready', 1)
    insert.run('pending', alice.user.id, Buffer.from(contents), 'sqlite', 'ready', Date.now() + 300000)
    insert.run('remote', alice.user.id, Buffer.from(contents), 's3:foreign', 'ready', 1)
    writeFileSync(path('remote'), contents)
    fixture.prepare('UPDATE files_attachments SET due_at=1 WHERE id=?').run(shared.id)
  } finally { fixture.close() }

  const saved = await serve(dir, async (origin, db) => {
    const row = (id: string) => db.prepare('SELECT *,length(data) AS backup FROM files_attachments WHERE id=?').get(id)
    const read = async (id: string, status = 200, headers: Record<string, string> = owner, method = 'GET') => {
      const res = await fetch(origin + route + '/' + id, { headers, method, signal: AbortSignal.timeout(5000) })
      assert.equal(res.status, status, method + ' ' + id)
      return res
    }
    const post = async (body: BodyInit, status: number, headers: Record<string, string> = owner) => {
      const res = await fetch(origin + route, { method: 'POST', body, headers, signal: AbortSignal.timeout(15000) })
      assert.equal(res.status, status)
      return res
    }
    const deadline = Date.now() + 5000
    const recovering = db.prepare("SELECT 1 FROM files_attachments WHERE storage<>'s3:foreign' AND (due_at=1 OR state<>'ready')")
    while (recovering.get() && Date.now() < deadline) await delay(20)
    assert.equal(row(shared.id)?.due_at, null)
    assert.equal(existsSync(abandoned), false)
    for (const id of ['writing', 'deleting', 'ready']) {
      assert.equal(row(id), undefined)
      assert.equal(existsSync(path(id)), false)
    }
    assert.equal(row('legacy')?.backup, 8)
    assert.equal(row('legacy')?.storage, 'local')
    assert.equal(readFileSync(path('legacy'), 'utf8'), contents)
    writeFileSync(path('legacy'), 'broken!!')
    assert.equal(await (await read('legacy')).text(), contents)
    assert.equal(await (await read('pending', 206, { ...owner, range: 'bytes=-2' })).text(), 'gh')
    await read('remote', 404)
    assert.equal(row('remote')?.due_at, 1)
    assert.equal(readFileSync(path('remote'), 'utf8'), contents)
    db.exec("DELETE FROM files_attachments WHERE id='remote'")

    await read(shared.id, 401, {})
    await read(shared.id, 401, { authorization: revoked.authorization })
    await read(shared.id, 401, { ...member, 'x-expected-user': alice.user.id })
    await read(shared.id, 404, { cookie: admin.cookie, range: 'bytes=900-' })
    const head = await read(shared.id, 200, { ...member, range: 'bytes=0-1' }, 'HEAD')
    assert.equal(await head.text(), '')
    assert.equal(head.headers.get('content-length'), '8')
    assert.equal(head.headers.get('accept-ranges'), 'bytes')
    assert.equal(head.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.equal(head.headers.get('content-disposition'), "attachment; filename*=UTF-8''%E8%A1%8C%E7%A8%8B%20%281%29.txt")
    assert.equal(head.headers.get('cache-control'), 'private, no-store')
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff')
    assert.match(head.headers.get('content-security-policy')!, /sandbox/)
    const etag = '"' + digest(Buffer.from(contents)) + '"'
    assert.equal(head.headers.get('etag'), etag)
    for (const [range, body, bounds] of [['1-3', 'bcd', '1-3'], ['4-', 'efgh', '4-7'], ['-2', 'gh', '6-7'], ['6-100', 'gh', '6-7']]) {
      const res = await read(shared.id, 206, { ...member, range: 'bytes=' + range, 'if-range': etag })
      assert.equal(res.headers.get('content-range'), 'bytes ' + bounds + '/8')
      assert.equal(await res.text(), body)
    }
    assert.equal(await (await read(shared.id, 200, { ...member, range: 'bytes=1-2', 'if-range': '"old"' })).text(), contents)
    for (const range of ['8-', '4-3', '-0', '1-2,4-5', '-', 'foo']) {
      const res = await read(shared.id, 416, { ...member, range: 'bytes=' + range })
      assert.equal(res.headers.get('content-range'), 'bytes */8')
      assert.equal(await res.text(), '')
    }

    // Leave the old grant in place to prove that the live room, membership and message all matter.
    db.exec("UPDATE chat_rooms SET closed=1 WHERE id='trip'")
    await read(shared.id, 404, member, 'HEAD')
    db.exec("UPDATE chat_rooms SET closed=0 WHERE id='trip'")
    db.prepare("UPDATE chat_members SET endSeq=5 WHERE roomId='trip' AND participantId=? AND endSeq IS NULL").run(bob.user.id)
    await read(shared.id, 404, member)
    db.prepare("INSERT INTO chat_members VALUES('trip',?,'human',6,NULL,5)").run(bob.user.id)
    await read(shared.id, 404, { ...member, range: 'bytes=-2' })
    db.prepare('DELETE FROM attachment_access WHERE user_id=? AND attachment_id=?').run(bob.user.id, shared.id)

    await post(form('x.txt'), 401, {})
    await post(form('x.txt'), 403, { ...owner, origin: 'https://other.example.test' })
    await post(form('../bad.txt'), 400)
    await post(form('bad\u202etxt.txt'), 400)
    await post(form('empty.txt', ''), 400)
    await post(form('bad.txt', new Uint8Array([255])), 400)
    await post(form('fake.png'), 415)
    await post(form('fake.mp3', new Uint8Array([255, 251, 144, 0])), 415)
    await post(form('video.mp4', mp4('soun', 'vide')), 415)
    await post(form('fake.svg', '<svg/>'), 415)
    const duplicate = form('a.txt')
    duplicate.append('file', new Blob(['b']), 'b.txt')
    await post(duplicate, 400)
    await post('--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nx', 400,
      { ...owner, 'content-type': 'multipart/form-data; boundary=x' })
    await post(form('oversize.txt', 'x'.repeat(8 * mib + 1)), 413)
    const max = await (await post(form('exact.txt', 'x'.repeat(8 * mib)), 200)).json()
    assert.equal(max.size, 8 * mib)
    const wav = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex')
    const audio = await (await post(form('录音.wav', wav), 200)).json()
    assert.equal(audio.mime, 'audio/wav')
    assert.match((await read(audio.id)).headers.get('content-disposition')!, /^inline/)
    writeFileSync(path(audio.id), Buffer.alloc(wav.length))
    await read(audio.id, 503)
    writeFileSync(path(audio.id), wav)
    const samples = {
      mp3: Buffer.concat([Buffer.from('fffb9000', 'hex'), Buffer.alloc(413)]),
      m4a: mp4('soun'), mp4: mp4('soun'),
      webm: Buffer.from('\x1a\x45\xdf\xa3webm\x83\x81\x02A_OPUS\x1f\x43\xb6\x75', 'latin1'),
      ogg: Buffer.concat([Buffer.from('OggS\0\x02'), Buffer.alloc(20), Buffer.from('\x01\x13OpusHead'), Buffer.alloc(11)]),
      png: Buffer.from('89504e470d0a1a0a', 'hex'), jpeg: Buffer.from('ffd8ff', 'hex'),
      webp: Buffer.from('RIFF1234WEBP'), gif: Buffer.from('GIF89a'), pdf: Buffer.from('%PDF-1.5'),
      json: Buffer.from('{}'), csv: Buffer.from('a,b'),
    }
    for (const [ext, bytes] of Object.entries(samples)) {
      const name = 'sample.' + ext
      const uploaded = await (await post(form(name, bytes), 200)).json()
      assert.equal(uploaded.mime, detectType(name, bytes), name)
      assert.equal(uploaded.size, bytes.length)
    }

    const before = readdirSync(root)
    // Revoke this one session between reservation and publication. The authenticated owner has another device.
    db.prepare('CREATE TABLE test_revocation AS SELECT id FROM auth_session WHERE token=?').run(temporary.authorization.slice(7))
    db.exec("CREATE TRIGGER revoke_upload AFTER INSERT ON files_attachments BEGIN " +
      "DELETE FROM auth_session WHERE id IN (SELECT id FROM test_revocation); END")
    await post(form('revoked.txt'), 401, { cookie: temporary.cookie })
    db.exec('DROP TRIGGER revoke_upload; DROP TABLE test_revocation')
    await read(shared.id, 401, { cookie: temporary.cookie })
    db.exec("CREATE TRIGGER fail_publish BEFORE UPDATE OF state ON files_attachments WHEN NEW.state='ready' " +
      "BEGIN SELECT RAISE(ABORT, 'private detail'); END")
    const failed = await post(form('failure.txt'), 503)
    assert.doesNotMatch(await failed.text(), /private detail/)
    db.exec('DROP TRIGGER fail_publish')
    assert.deepEqual(readdirSync(root), before)
    assert.deepEqual(readdirSync(staging), [])
    assert.equal(db.prepare("SELECT 1 FROM files_attachments WHERE state<>'ready'").get(), undefined)

    const file: Attachment = await (await post(form('  cafe\u0301.md  '), 200)).json()
    assert.deepEqual(file, { id: file.id, name: 'café.md', mime: 'text/markdown', size: 8 })
    assert.equal(readFileSync(path(file.id), 'utf8'), contents)
    assert.equal(row(file.id)?.digest, digest(Buffer.from(contents)))
    assert.equal(row(file.id)?.backup, 0)
    const soon = Date.now() + 10000
    db.prepare('UPDATE files_attachments SET due_at=? WHERE id=?').run(soon, file.id)
    await read(file.id, 404, member, 'HEAD')
    assert.equal(row(file.id)?.due_at, soon)
    await read(file.id, 200, owner, 'HEAD')
    assert.ok(Number(row(file.id)?.due_at) > soon)

    db.prepare("INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,due_at) " +
      "VALUES('quota',?,'other.txt','text/plain',?,X'',0,'local',NULL)").run(bob.user.id, 256 * mib - 1)
    const race = await Promise.all(['a', 'b'].map(value => fetch(origin + route, {
      headers: member, method: 'POST', body: form('last.txt', value), signal: AbortSignal.timeout(5000),
    })))
    assert.deepEqual(race.map(res => res.status).sort(), [200, 413])
    db.exec("DELETE FROM files_attachments WHERE id='quota'")
    const other = { authorization: admin.authorization }
    for (let i = 0; i < 32; i++) await post('invalid', 400, other)
    const limited = await post('invalid', 429, other)
    assert.ok(Number(limited.headers.get('retry-after')) > 0)
    return file
  })

  const back = await createApplication(dir, false)
  try {
    const link = route + '/' + saved.id
    const res = await back.app.request(link, { headers: owner })
    assert.equal(await res.text(), contents)
    await share(back.app, accounts, saved)
    assert.equal(back.services.db.prepare('SELECT due_at FROM files_attachments WHERE id=?').get(saved.id)?.due_at, null)
    assert.equal(await (await back.app.request(link, { headers: member })).text(), contents)
    assert.equal(back.services.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.deepEqual(back.services.db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { await back.close() }
  console.log('Hono → Axum → Hono attachment handoff, visibility, ranges, recovery, limits and rollback passed.')
}

const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-files-'))
try { await exercise(dir.path) } finally { dir.remove() }
