import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Attachment } from '../../contracts/index.ts'
import type { AppEnv } from '../../contracts/server.ts'
import { fixture as messaging } from '../../messaging/tests/fixture.ts'
import { createFiles } from '../index.ts'
import { digest } from '../storage.ts'
import { transfers, userError } from '../transfer.ts'
import { alice, bob, fixture } from './app.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

let f: ReturnType<typeof fixture>
beforeEach(() => {
  vi.stubEnv('FILE_STORAGE', 'local')
  f = fixture()
})
afterEach(() => {
  f.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function path(id: string) {
  return join(f.dir, 'files', id)
}

function due(id: string) {
  return f.db.prepare('SELECT due_at FROM files_attachments WHERE id = ?').get(id)?.due_at
}

async function upload(name = 'a.txt', text = 'abcdefgh') {
  const response = await f.upload(name, text)
  expect(response.status).toBe(200)
  return await response.json() as Attachment
}

it('persists verified files outside SQLite, handles single ranges and refuses corrupted objects', async () => {
  const file = await upload()
  const link = '/api/files/' + file.id
  const row = f.db.prepare('SELECT storage, digest, length(data) AS bytes FROM files_attachments').get()
  expect(row).toEqual({ storage: 'local', bytes: 0, digest: digest(Buffer.from('abcdefgh')) })
  expect(readFileSync(path(file.id), 'utf8')).toBe('abcdefgh')
  const head = await f.app.request(link, { method: 'HEAD', headers: { 'x-user': alice.id } })
  expect(head.status).toBe(200)
  expect(head.headers.get('content-length')).toBe('8')
  expect(head.headers.get('accept-ranges')).toBe('bytes')
  expect(await head.text()).toBe('')
  const part = (range: string, extra = {}) => f.app.request(link, { headers: { 'x-user': alice.id, range, ...extra } })
  for (const [range, body, bounds] of [['1-3', 'bcd', '1-3'], ['4-', 'efgh', '4-7'], ['-2', 'gh', '6-7'], ['6-100', 'gh', '6-7']]) {
    const response = await part('bytes=' + range)
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes ' + bounds + '/8')
    expect(response.headers.get('content-length')).toBe(String(body.length))
    expect(await response.text()).toBe(body)
  }
  expect((await part('bytes=1-3', { 'if-range': '"old"' })).status).toBe(200)
  for (const range of ['8-', '4-3', '-0', '1-2,4-5', '-', 'foo']) {
    const response = await part('bytes=' + range)
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */8')
  }
  expect((await part('bytes=8-', { 'x-user': bob.id })).status).toBe(404)
  writeFileSync(path(file.id), 'wrong!!!')
  expect((await f.get(link)).status).toBe(503)
})

it('migrates a pre-upgrade database after interruption and retains the original grant and recovery copy', async () => {
  f.close()
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE files_attachments (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
  )`)
  const id = randomUUID()
  db.prepare("INSERT INTO files_attachments VALUES (?, 'alice', 'old.txt', 'text/plain', 6, ?, 1, NULL)")
    .run(id, Buffer.from('legacy'))
  f = fixture(db)
  db.prepare('INSERT INTO attachment_access VALUES (?, ?, ?)').run(id, bob.id, 'room')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  // A directory at the destination prevents publishing the copy.
  mkdirSync(path(id))
  const row = db.prepare('SELECT storage, length(data) AS backup FROM files_attachments WHERE id = ?')
  const link = '/api/files/' + id
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Attachment maintenance deferred', id))
  expect(row.get(id)).toEqual({ storage: 'sqlite', backup: 6 })
  expect(await (await f.get(link, bob)).text()).toBe('legacy')
  f.files.close()
  rmdirSync(path(id))
  db.prepare('UPDATE files_attachments SET due_at = 0 WHERE id = ?').run(id)
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => { c.set('user', bob); await next() })
  const resumed = createFiles(app, f.services)
  try {
    await vi.waitFor(() => expect(row.get(id)).toEqual({ storage: 'local', backup: 6 }))
    expect(readFileSync(path(id), 'utf8')).toBe('legacy')
    expect(await (await app.request(link)).text()).toBe('legacy')
    writeFileSync(path(id), 'broken')
    expect(await (await app.request(link)).text()).toBe('legacy')
  } finally {
    resumed.close()
  }
})

it('retains drafts on owner HEAD, pins only successful sends and revokes access on leave and rejoin', async () => {
  const chat = messaging(f.db)
  chat.services.files = f.files
  try {
    const room = await chat.create({ kind: 'group', memberIds: [bob.id] })
    await chat.decide(chat.bob, bob.id)
    const file = await upload()
    const link = '/api/files/' + file.id
    const check = (id: string) => f.app.request(link, { method: 'HEAD', headers: { 'x-user': id } })
    const pending = Date.now() + 10000
    f.db.prepare('UPDATE files_attachments SET due_at = ? WHERE id = ?').run(pending, file.id)
    expect((await check(bob.id)).status).toBe(404)
    expect(due(file.id)).toBe(pending)
    expect((await check(alice.id)).status).toBe(200)
    expect(due(file.id)).toBeGreaterThan(pending)
    const draft = { clientMessageId: 'shared', attachments: [file], text: '' }
    f.db.exec("CREATE TRIGGER fail_send BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'failed send'); END")
    expect(() => chat.chat.send(alice, room.id, draft)).toThrow('failed send')
    expect(due(file.id)).toBeGreaterThan(pending)
    f.db.exec('DROP TRIGGER fail_send')
    const message = chat.chat.send(alice, room.id, draft)
    expect(chat.chat.send(alice, room.id, draft).id).toBe(message.id)
    expect(due(file.id)).toBeNull()
    expect((await check(bob.id)).status).toBe(200)
    expect((await f.get(link, bob)).status).toBe(200)
    const group = 'conversations/' + room.id
    await chat.request(chat.bob, group + '/leave', {})
    expect((await check(bob.id)).status).toBe(404)
    await chat.request(chat.alice, group + '/invite', { memberIds: [bob.id] })
    await chat.decide(chat.bob, bob.id)
    expect((await check(bob.id)).status).toBe(404)
    expect((await f.get(link, bob)).status).toBe(404)
  } finally {
    chat.chat.close()
  }
})

it('reaps abandoned uploads and interrupted writes, retaining active drafts, grants and generated results', async () => {
  const draft = await upload()
  const abandoned = await upload()
  const shared = await upload()
  const partial = await upload()
  const link = await f.use('create_document')({ name: 'report.txt', content: 'report' })
  const generated = link.slice(link.lastIndexOf('/') + 1, -1)
  f.files.close()
  f.db.prepare('UPDATE files_attachments SET due_at = 1 WHERE id IN (?, ?, ?)').run(abandoned.id, shared.id, partial.id)
  f.db.prepare("UPDATE files_attachments SET state = 'writing' WHERE id = ?").run(partial.id)
  f.db.prepare("INSERT INTO attachment_access VALUES (?, 'bob', 'room')").run(shared.id)
  const restarted = createFiles(new Hono(), f.services)
  try {
    await vi.waitFor(() => expect(due(partial.id)).toBeUndefined())
    expect(existsSync(path(abandoned.id))).toBe(false)
    expect(existsSync(path(partial.id))).toBe(false)
    expect(existsSync(path(draft.id))).toBe(true)
    expect(existsSync(path(shared.id))).toBe(true)
    expect(existsSync(path(generated))).toBe(true)
    expect(due(generated)).toBeNull()
  } finally {
    restarted.close()
  }
})

it('limits real multipart bytes, counts quota atomically and cleans temporary files on rejection', async () => {
  const max = 8 * 1024 * 1024
  const uploaded = await upload('exact.txt', 'x'.repeat(max))
  expect(uploaded.size).toBe(max)
  expect((await f.upload('large.txt', 'x'.repeat(max + 1))).status).toBe(413)
  const body = new FormData()
  body.append('file', new Blob(['a']), 'a.txt')
  body.append('file', new Blob(['b']), 'b.txt')
  const duplicate = await f.app.request('/api/files', { method: 'POST', body, headers: { 'x-user': alice.id } })
  expect(duplicate.status).toBe(400)
  expect(() => f.files.verify(alice, Array(7).fill(uploaded))).toThrow('6')
  f.db.prepare('UPDATE files_attachments SET size = ?').run(256 * 1024 * 1024 - 1)
  const responses = await Promise.all([f.upload('a.txt', 'a'), f.upload('b.txt', 'b')])
  expect(responses.map(response => response.status).sort()).toEqual([200, 413])
  expect(readdirSync(path('.staging'))).toHaveLength(0)
  expect(readdirSync(path('')).filter(name => !name.startsWith('.'))).toHaveLength(2)
  expect(userError({ errcode: 13 })).toMatchObject({ status: 507 })
})

it('releases quota and cleans up on disk exhaustion, truncated forms and cancellation', async () => {
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('private path'), { code: 'ENOSPC' }))
  const failed = await f.upload('a.txt', 'data')
  expect(failed.status).toBe(507)
  expect(await failed.text()).not.toContain('private path')
  const headers = { 'x-user': alice.id, 'content-type': 'multipart/form-data; boundary=upload' }
  const partial = '--upload\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhello'
  const truncated = await f.app.request('/api/files', { method: 'POST', headers, body: partial })
  expect(truncated.status).toBe(400)
  const controller = new AbortController()
  const body = new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode(partial)) } })
  const request = new Request('http://localhost/api/files', {
    method: 'POST', headers, body, signal: controller.signal, duplex: 'half',
  } as RequestInit)
  const pending = f.app.request(request)
  await vi.waitFor(() => expect(readdirSync(path('.staging'))).toHaveLength(1))
  controller.abort()
  expect((await pending).status).toBe(408)
  expect(readdirSync(path('.staging'))).toEqual([])
  expect(f.db.prepare('SELECT id FROM files_attachments').get()).toBeUndefined()
  expect((await f.upload('a.txt', 'data')).status).toBe(200)
})

it('throttles concurrent uploads per account and recovers after byte and request windows', async () => {
  const simultaneous = await Promise.all(Array.from({ length: 4 }, () => f.upload('file.txt', 'one')))
  expect(simultaneous.map(response => response.status).sort()).toEqual([200, 200, 200, 429])
  expect(simultaneous.find(response => response.status === 429)?.headers.get('Retry-After')).toBe('2')
  expect((await f.upload('file.txt', 'two')).status).toBe(200)
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const limit = transfers(2, 3, 8)
  const use = (size: number, id = alice.id) => limit(id, async charge => {
    charge(size)
    return new Response(null)
  })
  expect((await use(8)).status).toBe(200)
  expect((await use(1)).status).toBe(429)
  expect((await use(0)).status).toBe(200)
  expect((await use(0)).status).toBe(429)
  expect((await use(1, bob.id)).status).toBe(200)
  now.mockReturnValue(61000)
  expect((await use(1)).status).toBe(200)
})
