import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Attachment, User } from '../contracts/index.ts'
import { UserError } from '../contracts/server.ts'
import { maxBytes } from './formats.ts'
import type { Access } from './network.ts'
import { type ByteRange, type ObjectInfo, checkBytes, createStorage, digest, failure } from './storage.ts'

const draftLifetime = 30 * 86400000
const retryDelay = 5 * 60000
const unavailable = () => new UserError('附件不存在、已过期或无权读取，请重新选择附件。', 404)
type FileRow = Attachment & ObjectInfo & { owner_id: string; due_at: number | null; backup: number }
type PendingFile = ObjectInfo & { state: string; due_at: number }
type Source = { id: string; checksum: string; signal: AbortSignal } | { generation: string; access: Access }

function install(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS files_attachments (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
      size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS files_owner ON files_attachments(owner_id, size);
  `)
  // Existing rows start readable and due for copy. New bytes never go into the legacy BLOB column.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('files_attachments') WHERE name='storage'").get()) {
    db.exec(`
      SAVEPOINT files_schema;
      ALTER TABLE files_attachments ADD COLUMN storage TEXT NOT NULL DEFAULT 'sqlite';
      ALTER TABLE files_attachments ADD COLUMN digest TEXT NOT NULL DEFAULT '';
      ALTER TABLE files_attachments ADD COLUMN state TEXT NOT NULL DEFAULT 'ready';
      ALTER TABLE files_attachments ADD COLUMN due_at INTEGER DEFAULT 0;
      CREATE INDEX files_due ON files_attachments(due_at) WHERE due_at IS NOT NULL;
      RELEASE files_schema;
    `)
  }
}

export function repository(db: DatabaseSync, dir: string, shutdown: AbortSignal) {
  const objects = createStorage(dir)
  install(db)
  const owned = db.prepare(`SELECT id, name, mime, size FROM files_attachments
    WHERE id = ? AND owner_id = ? AND state = 'ready'`)
  const metadata = db.prepare(`SELECT id, owner_id, name, mime, size, storage, digest, due_at, length(data) AS backup
    FROM files_attachments WHERE id = ? AND state = 'ready'`)
  const hasGrants = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'attachment_access'")
  const reserve = db.prepare(`
    INSERT INTO files_attachments (id, owner_id, name, mime, size, data, created_at, storage, digest, state, due_at)
    SELECT ?, ?, ?, ?, ?, X'', ?, ?, ?, 'writing', ?
    WHERE (SELECT coalesce(sum(size), 0) FROM files_attachments WHERE owner_id = ?) + ? <= ?
  `)

  function findOwned(user: User, id: string) {
    if (typeof id !== 'string' || id.length !== 36) return
    return owned.get(id, user.id) as Attachment | undefined
  }

  function verify(user: User, attachments: Attachment[]) {
    if (!Array.isArray(attachments) || attachments.length > 6) throw new UserError('每条消息最多可附 6 个文件。')
    const seen = new Set<string>()
    const files = attachments.map(item => {
      const file = findOwned(user, item?.id)
      if (!file || seen.has(file.id)) throw unavailable()
      seen.add(file.id)
      return { ...file }
    })
    // Chat runs verify inside its write transaction. Standalone previews must not permanently pin drafts.
    if (db.isTransaction) {
      const pin = db.prepare("UPDATE files_attachments SET due_at = NULL WHERE id = ? AND storage <> 'sqlite' AND due_at IS NOT NULL")
      for (const file of files) pin.run(file.id)
    }
    return files
  }

  function authorize(id: string, user: User, shared = false) {
    const file = metadata.get(id) as FileRow | undefined
    if (!file) throw unavailable()
    if (file.owner_id !== user.id) {
      if (!shared || !hasGrants.get()) throw unavailable()
      const grant = db.prepare('SELECT 1 FROM attachment_access WHERE attachment_id = ? AND user_id = ?')
      if (!grant.get(id, user.id)) throw unavailable()
    } else if (file.storage !== 'sqlite' && file.due_at !== null && file.due_at < Date.now() + draftLifetime - 3600000) {
      db.prepare("UPDATE files_attachments SET due_at = ? WHERE id = ? AND state = 'ready' AND due_at = ?")
        .run(Date.now() + draftLifetime, id, file.due_at)
    }
    return file
  }

  function original(file: ObjectInfo) {
    if (file.size <= 0 || file.size > maxBytes) throw failure()
    const row = db.prepare('SELECT data FROM files_attachments WHERE id = ? AND length(data) = ?').get(file.id, file.size)
    if (!row) throw failure()
    const data = Buffer.from(row.data as Uint8Array)
    checkBytes(file, data)
    return data
  }

  async function read(file: FileRow, signal: AbortSignal, range?: ByteRange, head = false) {
    if (file.storage !== 'sqlite') {
      try {
        if (!head) return await objects.get(file, signal, range)
        await objects.head(file, signal)
        return null
      } catch (error) {
        signal.throwIfAborted()
        if (!file.backup) throw error
      }
    }
    if (file.backup !== file.size) throw failure()
    if (head) return null
    const data = original(file)
    return range ? data.subarray(range.start, range.end + 1) : data
  }

  function reschedule(file: PendingFile, due: number | null) {
    db.prepare(`UPDATE files_attachments SET due_at = ?
      WHERE id = ? AND storage = ? AND state = ? AND due_at = ?`)
      .run(due, file.id, file.storage, file.state, file.due_at)
  }

  async function discard(file: PendingFile) {
    // Serialize the grant check and tombstone with message sends. Release the lock before storage I/O.
    const retryAt = Date.now() + retryDelay
    let claimed = false
    db.exec('BEGIN IMMEDIATE')
    try {
      if (file.state === 'ready' && hasGrants.get()
        && db.prepare('SELECT 1 FROM attachment_access WHERE attachment_id = ?').get(file.id)) {
        reschedule(file, null)
      } else {
        const result = db.prepare(`UPDATE files_attachments SET state = 'deleting', generation = NULL, due_at = ?
          WHERE id = ? AND storage = ? AND state = ? AND due_at = ?`)
          .run(retryAt, file.id, file.storage, file.state, file.due_at)
        claimed = result.changes === 1
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (!claimed) return
    await objects.remove(file, AbortSignal.any([shutdown, AbortSignal.timeout(60000)]))
    shutdown.throwIfAborted()
    db.prepare("DELETE FROM files_attachments WHERE id = ? AND storage = ? AND state = 'deleting' AND due_at = ?")
      .run(file.id, file.storage, retryAt)
  }

  async function save(owner: string, name: string, mime: string, data: Buffer, source: Source) {
    const generated = 'generation' in source
    const signal = generated ? source.access.signal : source.signal
    signal.throwIfAborted()
    const id = generated ? randomUUID() : source.id
    const size = data.length
    const now = Date.now()
    const file = {
      id, size, storage: objects.storage, digest: generated ? digest(data) : source.checksum,
      state: 'writing', due_at: now + retryDelay,
    }
    const result = reserve.run(id, owner, name, mime, size, now, file.storage, file.digest,
      file.due_at, owner, size, 256 * 1024 * 1024)
    if (!result.changes) throw new UserError('附件存储空间已满，每个账号最多 256 MiB。', 413)
    try {
      await objects.put(file, data, signal, !generated)
      signal.throwIfAborted()
      if (generated) source.access.check()
      const published = db.prepare(`UPDATE files_attachments SET state = 'ready', generation = ?, due_at = ?
        WHERE id = ? AND state = 'writing'`)
        .run(generated ? source.generation : null, generated ? null : Date.now() + draftLifetime, id)
      if (!published.changes) throw failure()
      return { id, name, mime, size }
    } catch (error) {
      if (!shutdown.aborted) await discard(file).catch(() => {}) // due_at retries interrupted deletes
      throw error
    }
  }

  async function migrate(file: PendingFile) {
    const pending = db.prepare("SELECT 1 FROM files_attachments WHERE id = ? AND storage = 'sqlite' AND due_at = ?")
    if (!pending.get(file.id, file.due_at)) return
    const data = original(file)
    const target = { ...file, storage: objects.storage, digest: digest(data) }
    await objects.put(target, data, AbortSignal.any([shutdown, AbortSignal.timeout(60000)]))
    shutdown.throwIfAborted()
    db.prepare(`UPDATE files_attachments SET storage = ?, digest = ?, due_at = NULL
      WHERE id = ? AND storage = 'sqlite'`).run(target.storage, target.digest, file.id)
  }

  async function maintain() {
    const batch = db.prepare(`SELECT id, size, storage, digest, state, due_at FROM files_attachments
      WHERE due_at <= ? ORDER BY due_at LIMIT 16`).all(Date.now()) as PendingFile[]
    for (const file of batch) {
      shutdown.throwIfAborted()
      try {
        if (file.storage === 'sqlite') await migrate(file)
        else await discard(file)
      } catch {
        if (shutdown.aborted) return
        reschedule(file, Date.now() + retryDelay)
        console.warn('Attachment maintenance deferred', file.id)
      }
    }
    return batch.length === 16
  }

  let timer: NodeJS.Timeout
  let nextCleanup = 0
  async function tick() {
    let more = false
    try {
      more = await maintain() ?? false
      if (Date.now() >= nextCleanup) {
        nextCleanup = Date.now() + 3600000
        await objects.cleanStaging(shutdown)
      }
    } catch {
      if (!shutdown.aborted) console.warn('Attachment maintenance unavailable')
    }
    if (!shutdown.aborted) timer = setTimeout(tick, more ? 100 : 60000).unref()
  }
  timer = setTimeout(tick, 0).unref()
  shutdown.addEventListener('abort', () => {
    clearTimeout(timer)
    void objects.close()
  }, { once: true })
  return { verify, findOwned, authorize, read, save, stage: objects.stage }
}
