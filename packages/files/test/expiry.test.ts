import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createFiles } from '../index.ts'
import { digest } from '../storage.ts'
import { alice, bob, fixture } from './app.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function sharedDatabase() {
  vi.stubEnv('FILE_STORAGE', 'local')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'files-expiry-'))
  onTestFinished(() => dir.remove())
  const database = join(dir.path, 'instance.sqlite')
  const db = new DatabaseSync(database)
  db.exec('PRAGMA journal_mode=WAL')
  const f = fixture(db)
  onTestFinished(() => f.close())
  const writer = new DatabaseSync(database)
  onTestFinished(() => writer.close())

  // Seed the batch synchronously before createFiles runs its first maintenance tick.
  function expired(due: number) {
    const id = randomUUID()
    const data = Buffer.from('draft')
    const path = join(f.dir, 'files', id)
    writeFileSync(path, data)
    db.prepare(`INSERT INTO files_attachments (id, owner_id, name, mime, size, data, created_at, storage, digest, due_at)
      VALUES (?, 'alice', 'draft.txt', 'text/plain', ?, X'', 0, 'local', ?, ?)`).run(id, data.length, digest(data), due)
    return { id, path }
  }
  const row = db.prepare('SELECT state, due_at FROM files_attachments WHERE id = ?')
  return { ...f, writer, expired, row }
}

const renewed = Date.now() + 30 * 86400000
it.each([
  { action: 'send', grant: true, due: null },
  { action: 'pin', grant: false, due: null },
  { action: 'grant', grant: true, due: undefined },
  { action: 'renewal', grant: false, due: renewed },
  { action: 'send before a failed claim', grant: true, due: null, fail: true },
  { action: 'renewal before a failed claim', grant: false, due: renewed, fail: true },
])('preserves a concurrent $action during attachment expiry', async ({ grant, due, fail }) => {
  const { db, writer, expired, seedMessage, get, row } = sharedDatabase()
  const draft = expired(1)
  const abandoned = expired(2)
  if (grant) seedMessage(draft.id, bob.id, 'room')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let committed = false
  // SQLite authorizes a write before taking the lock. Commit from the other connection at that boundary.
  db.setAuthorizer((op, table, column) => {
    const begin = op === constants.SQLITE_TRANSACTION && table === 'BEGIN'
    const claim = op === constants.SQLITE_UPDATE && table === 'files_attachments' && column === 'state'
    if (!committed && (begin || claim)) {
      writer.exec('BEGIN IMMEDIATE')
      if (due !== undefined) {
        writer.prepare("UPDATE files_attachments SET due_at = ? WHERE id = ? AND state = 'ready'").run(due, draft.id)
      }
      if (grant) writer.prepare("INSERT INTO attachment_access VALUES (?, 'bob', 'room')").run(draft.id)
      writer.exec('COMMIT')
      committed = true
      if (fail) return constants.SQLITE_DENY
    }
    return constants.SQLITE_OK
  })

  await vi.waitFor(() => expect(row.get(abandoned.id)).toBeUndefined())
  expect(committed).toBe(true)
  if (fail) expect(warn).toHaveBeenCalledWith('Attachment maintenance deferred', draft.id)
  else expect(warn).not.toHaveBeenCalled()
  expect(existsSync(abandoned.path)).toBe(false)
  expect(existsSync(draft.path)).toBe(true)
  expect(row.get(draft.id)).toEqual({ state: 'ready', due_at: due ?? null })
  const response = await get('/api/files/' + draft.id, grant ? bob : alice)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('draft')
})

it.each(['ready', 'deleting'])('a stale HEAD cannot overwrite a concurrent %s deadline', async state => {
  const { db, writer, expired, app, row } = sharedDatabase()
  const draft = expired(1)
  const due = state === 'ready' ? null : Date.now() + 300000
  let committed = false
  db.setAuthorizer((op, table, column) => {
    if (!committed && op === constants.SQLITE_UPDATE && table === 'files_attachments' && column === 'due_at') {
      writer.prepare('UPDATE files_attachments SET state = ?, due_at = ? WHERE id = ?').run(state, due, draft.id)
      committed = true
    }
    return constants.SQLITE_OK
  })
  const response = await app.request('/api/files/' + draft.id, { method: 'HEAD', headers: { 'x-user': alice.id } })
  expect(response.status).toBe(state === 'ready' ? 200 : 404)
  expect(committed).toBe(true)
  expect(row.get(draft.id)).toEqual({ state, due_at: due })
})

it('retries a failed deletion after restart without the optional grant table', async () => {
  const { db, writer, expired, files, services, row } = sharedDatabase()
  const draft = expired(1)
  writer.exec('DROP TABLE attachment_access')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  // A directory at the object path makes the first removal fail.
  unlinkSync(draft.path)
  mkdirSync(draft.path)
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Attachment maintenance deferred', draft.id))
  expect(row.get(draft.id)?.state).toBe('deleting')
  expect(row.get(draft.id)?.due_at).toBeGreaterThan(Date.now())
  files.close()
  rmdirSync(draft.path)
  writeFileSync(draft.path, 'draft')
  db.prepare('UPDATE files_attachments SET due_at = 0 WHERE id = ?').run(draft.id)
  const restarted = createFiles(new Hono(), services)
  restarted.start()
  onTestFinished(() => restarted.close())
  await vi.waitFor(() => expect(row.get(draft.id)).toBeUndefined())
  expect(existsSync(draft.path)).toBe(false)
})

it('does not run background maintenance until start() is called', async () => {
  const { db, expired, files, services, row } = sharedDatabase()
  files.close()
  const draft = expired(1)
  const idle = createFiles(new Hono(), services)
  onTestFinished(() => idle.close())
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(row.get(draft.id)).toEqual({ state: 'ready', due_at: 1 })
  expect(existsSync(draft.path)).toBe(true)
  idle.start()
  await vi.waitFor(() => expect(row.get(draft.id)).toBeUndefined())
  expect(existsSync(draft.path)).toBe(false)
})
