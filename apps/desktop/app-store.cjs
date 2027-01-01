const { createHash, randomUUID } = require('node:crypto')
const { mkdirSync } = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const PERSONAL_PARTITION = 'personal'
const MAX_KEY_CHARS = 512
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024
const MAX_RECORD_BYTES = 2 * 1024 * 1024
const MAX_BATCH_OPS = 256
const MAX_SAFE_REVISION = Number.MAX_SAFE_INTEGER

class AppStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AppStoreError'
    this.code = code
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

function requireIdentifier(value, field, maxChars = MAX_KEY_CHARS) {
  if (typeof value !== 'string') {
    throw new AppStoreError('INVALID_ARGUMENT', `Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > maxChars || trimmed.includes('\0')) {
    throw new AppStoreError('INVALID_ARGUMENT', `Invalid ${field}`)
  }
  return trimmed
}

function requirePartitionKey(partitionKey) {
  return requireIdentifier(partitionKey, 'partitionKey')
}

function partitionKeyForAccount(server, serverId, userId) {
  const s = requireIdentifier(server, 'server')
  const id = requireIdentifier(serverId, 'serverId')
  const user = requireIdentifier(userId, 'userId')
  return `instance:${s}|${id}|${user}`
}

function partitionKind(partitionKey) {
  return partitionKey === PERSONAL_PARTITION ? 'personal' : 'account'
}

function encodeJsonPayload(value, field, maxBytes = MAX_RECORD_BYTES) {
  let encoded
  if (typeof value === 'string') {
    // Validate that string input is syntactically valid JSON.
    try {
      JSON.parse(value)
    } catch {
      throw new AppStoreError('INVALID_ARGUMENT', `${field} must be valid JSON`)
    }
    encoded = value
  } else {
    try {
      encoded = JSON.stringify(value)
    } catch {
      throw new AppStoreError('INVALID_ARGUMENT', `${field} must be JSON-serializable`)
    }
    if (typeof encoded !== 'string') {
      throw new AppStoreError('INVALID_ARGUMENT', `${field} must be JSON-serializable`)
    }
  }
  if (utf8Bytes(encoded) > maxBytes) {
    throw new AppStoreError('TOO_LARGE', `${field} exceeds ${maxBytes} bytes`)
  }
  return encoded
}

function requireOptionalRevision(expectedRevision) {
  if (expectedRevision === undefined || expectedRevision === null) return null
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= MAX_SAFE_REVISION) {
    throw new AppStoreError('INVALID_ARGUMENT', 'Invalid expectedRevision')
  }
  return expectedRevision
}

function requirePositiveInt(value, field, max = MAX_SAFE_REVISION) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new AppStoreError('INVALID_ARGUMENT', `Invalid ${field}`)
  }
  return value
}

function requireNonNegativeInt(value, field, max = MAX_SAFE_REVISION) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new AppStoreError('INVALID_ARGUMENT', `Invalid ${field}`)
  }
  return value
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_partitions (
  partition_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'account')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'stashed')),
  sync_cursor INTEGER NOT NULL DEFAULT 0 CHECK (sync_cursor >= 0),
  stashed_at INTEGER,
  revoked_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_releases (
  release_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  html TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  lock_json TEXT NOT NULL DEFAULT '{}',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_releases_app ON app_releases (app_id, version);

CREATE TABLE IF NOT EXISTS app_installations (
  partition_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  title TEXT NOT NULL,
  release_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  permissions_json TEXT NOT NULL DEFAULT '{}',
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (partition_key, installation_id),
  FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE,
  FOREIGN KEY (release_id) REFERENCES app_releases(release_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_app_installations_app ON app_installations (partition_key, app_id);

CREATE TABLE IF NOT EXISTS app_records (
  partition_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_key TEXT NOT NULL,
  value_json TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (partition_key, installation_id, collection, record_key),
  FOREIGN KEY (partition_key, installation_id) REFERENCES app_installations(partition_key, installation_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_app_records_collection
  ON app_records (partition_key, installation_id, collection, deleted);

CREATE TABLE IF NOT EXISTS app_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  partition_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_key TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
  revision INTEGER NOT NULL,
  value_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_app_changes_partition_seq
  ON app_changes (partition_key, seq);

CREATE TABLE IF NOT EXISTS app_outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  partition_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  client_op_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_key TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
  base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'inflight', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (partition_key, client_op_id),
  FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_app_outbox_partition_status
  ON app_outbox (partition_key, status, outbox_id);
`

class AppDataStore {
  constructor(dbPath, options = {}) {
    if (typeof dbPath !== 'string' || !dbPath) {
      throw new AppStoreError('INVALID_ARGUMENT', 'Database path is required')
    }
    this.dbPath = dbPath
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.closed = false
    this.inTransaction = false

    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec(SCHEMA_SQL)
  }

  assertOpen() {
    if (this.closed) {
      throw new AppStoreError('CLOSED', 'AppDataStore is closed')
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  getPragmas() {
    this.assertOpen()
    return {
      journalMode: String(this.db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(),
      synchronous: Number(this.db.prepare('PRAGMA synchronous').get().synchronous),
      foreignKeys: Number(this.db.prepare('PRAGMA foreign_keys').get().foreign_keys),
      busyTimeout: Number(this.db.prepare('PRAGMA busy_timeout').get().timeout),
    }
  }

  transaction(fn) {
    this.assertOpen()
    if (this.inTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.inTransaction = true
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure after a failed statement.
      }
      throw error
    } finally {
      this.inTransaction = false
    }
  }

  #formatPartition(row) {
    if (!row) return null
    return {
      partitionKey: row.partition_key,
      kind: row.kind,
      state: row.state,
      syncCursor: Number(row.sync_cursor),
      stashedAt: row.stashed_at === null ? null : Number(row.stashed_at),
      revokedReason: row.revoked_reason ?? null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  #assertPartitionNotStashed(partitionKey) {
    const row = this.db
      .prepare('SELECT state, revoked_reason FROM app_partitions WHERE partition_key = ?')
      .get(partitionKey)
    if (row && row.state === 'stashed') {
      throw new AppStoreError(
        'PARTITION_STASHED',
        `Partition ${partitionKey} is stashed (${row.revoked_reason || 'revoked'})`,
      )
    }
    return row
  }

  #ensureActivePartition(partitionKey, now) {
    const existing = this.#assertPartitionNotStashed(partitionKey)
    if (existing) return
    this.db
      .prepare(
        `INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
         VALUES (?, ?, 'active', 0, ?, ?)`,
      )
      .run(partitionKey, partitionKind(partitionKey), now, now)
  }

  #assertInstallationExists(partitionKey, installationId) {
    const row = this.db
      .prepare('SELECT installation_id FROM app_installations WHERE partition_key = ? AND installation_id = ?')
      .get(partitionKey, installationId)
    if (!row) {
      throw new AppStoreError('NOT_FOUND', `Installation ${installationId} not found in partition`)
    }
  }

  getPartition(partitionKey) {
    this.assertOpen()
    const key = requirePartitionKey(partitionKey)
    const row = this.db.prepare('SELECT * FROM app_partitions WHERE partition_key = ?').get(key)
    return this.#formatPartition(row)
  }

  // C12: 401 revoked — lock partition and preserve all local records, installations, changes and outbox.
  stashRevoked(partitionKey, reason = '401_revoked') {
    const key = requirePartitionKey(partitionKey)
    const reasonText = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 256) : '401_revoked'
    return this.transaction(() => {
      const now = this.now()
      const existing = this.db.prepare('SELECT partition_key FROM app_partitions WHERE partition_key = ?').get(key)
      if (existing) {
        this.db
          .prepare(
            `UPDATE app_partitions
             SET state = 'stashed', stashed_at = ?, revoked_reason = ?, updated_at = ?
             WHERE partition_key = ?`,
          )
          .run(now, reasonText, now, key)
      } else {
        this.db
          .prepare(
            `INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, stashed_at, revoked_reason, created_at, updated_at)
             VALUES (?, ?, 'stashed', 0, ?, ?, ?, ?)`,
          )
          .run(key, partitionKind(key), now, reasonText, now, now)
      }
      const counts = {
        installations: Number(
          this.db.prepare('SELECT COUNT(*) AS c FROM app_installations WHERE partition_key = ?').get(key).c,
        ),
        records: Number(
          this.db.prepare('SELECT COUNT(*) AS c FROM app_records WHERE partition_key = ?').get(key).c,
        ),
        outbox: Number(
          this.db.prepare('SELECT COUNT(*) AS c FROM app_outbox WHERE partition_key = ?').get(key).c,
        ),
      }
      return {
        partition: this.#formatPartition(
          this.db.prepare('SELECT * FROM app_partitions WHERE partition_key = ?').get(key),
        ),
        preserved: counts,
      }
    })
  }

  // Re-authenticating the same account restores its stashed partition without losing offline work.
  restorePartition(partitionKey) {
    const key = requirePartitionKey(partitionKey)
    return this.transaction(() => {
      const now = this.now()
      const existing = this.db.prepare('SELECT partition_key FROM app_partitions WHERE partition_key = ?').get(key)
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
             VALUES (?, ?, 'active', 0, ?, ?)`,
          )
          .run(key, partitionKind(key), now, now)
      } else {
        this.db
          .prepare(
            `UPDATE app_partitions
             SET state = 'active', stashed_at = NULL, revoked_reason = NULL, updated_at = ?
             WHERE partition_key = ?`,
          )
          .run(now, key)
      }
      return this.#formatPartition(
        this.db.prepare('SELECT * FROM app_partitions WHERE partition_key = ?').get(key),
      )
    })
  }

  // C12: 401 deleted — permanently purge all local data for the deleted account partition.
  wipeDeleted(partitionKey) {
    const key = requirePartitionKey(partitionKey)
    return this.transaction(() => {
      const deletedOutbox = Number(
        this.db.prepare('DELETE FROM app_outbox WHERE partition_key = ?').run(key).changes,
      )
      const deletedChanges = Number(
        this.db.prepare('DELETE FROM app_changes WHERE partition_key = ?').run(key).changes,
      )
      const deletedRecords = Number(
        this.db.prepare('DELETE FROM app_records WHERE partition_key = ?').run(key).changes,
      )
      const deletedInstallations = Number(
        this.db.prepare('DELETE FROM app_installations WHERE partition_key = ?').run(key).changes,
      )
      const deletedPartition = Number(
        this.db.prepare('DELETE FROM app_partitions WHERE partition_key = ?').run(key).changes,
      )
      const prunedReleases = Number(
        this.db
          .prepare(
            `DELETE FROM app_releases
             WHERE release_id NOT IN (
               SELECT DISTINCT release_id FROM app_installations WHERE release_id IS NOT NULL
             )`,
          )
          .run().changes,
      )
      return {
        wiped: true,
        partitionKey: key,
        deletedPartition,
        deletedInstallations,
        deletedRecords,
        deletedChanges,
        deletedOutbox,
        prunedReleases,
      }
    })
  }

  putRelease({ releaseId, appId, version, html, sha256, lockJson = '{}', manifestJson = '{}' }) {
    const id = requireIdentifier(releaseId, 'releaseId')
    const app = requireIdentifier(appId, 'appId')
    const ver = requirePositiveInt(version, 'version')
    if (typeof html !== 'string' || !html.length) {
      throw new AppStoreError('INVALID_ARGUMENT', 'html must be a non-empty string')
    }
    const byteSize = utf8Bytes(html)
    if (byteSize > MAX_BUNDLE_BYTES) {
      throw new AppStoreError('TOO_LARGE', `Release HTML exceeds ${MAX_BUNDLE_BYTES} bytes`)
    }
    const digest = sha256Hex(html)
    if (sha256 !== undefined && sha256 !== null) {
      if (typeof sha256 !== 'string' || sha256.toLowerCase() !== digest) {
        throw new AppStoreError('INVALID_ARGUMENT', 'Release sha256 mismatch')
      }
    }
    const encodedLock = encodeJsonPayload(lockJson, 'lockJson', 256 * 1024)
    const encodedManifest = encodeJsonPayload(manifestJson, 'manifestJson', 256 * 1024)

    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM app_releases WHERE release_id = ?').get(id)
      if (existing) {
        if (existing.sha256 !== digest) {
          throw new AppStoreError(
            'IMMUTABLE_RELEASE_CONFLICT',
            `Immutable release ${id} already exists with different content`,
          )
        }
        return {
          created: false,
          releaseId: existing.release_id,
          appId: existing.app_id,
          version: Number(existing.version),
          sha256: existing.sha256,
          lockJson: existing.lock_json,
          manifestJson: existing.manifest_json,
          byteSize: Number(existing.byte_size),
          createdAt: Number(existing.created_at),
        }
      }
      const now = this.now()
      this.db
        .prepare(
          `INSERT INTO app_releases (release_id, app_id, version, html, sha256, lock_json, manifest_json, byte_size, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, app, ver, html, digest, encodedLock, encodedManifest, byteSize, now)
      return {
        created: true,
        releaseId: id,
        appId: app,
        version: ver,
        sha256: digest,
        lockJson: encodedLock,
        manifestJson: encodedManifest,
        byteSize,
        createdAt: now,
      }
    })
  }

  getRelease(releaseId) {
    this.assertOpen()
    const id = requireIdentifier(releaseId, 'releaseId')
    const row = this.db.prepare('SELECT * FROM app_releases WHERE release_id = ?').get(id)
    if (!row) return null
    if (sha256Hex(row.html) !== row.sha256) {
      throw new AppStoreError('CORRUPT_RELEASE', `Release ${id} failed SHA-256 verification`)
    }
    return {
      releaseId: row.release_id,
      appId: row.app_id,
      version: Number(row.version),
      html: row.html,
      sha256: row.sha256,
      lockJson: row.lock_json,
      manifestJson: row.manifest_json,
      byteSize: Number(row.byte_size),
      createdAt: Number(row.created_at),
    }
  }

  #formatInstallation(row) {
    if (!row) return null
    return {
      partitionKey: row.partition_key,
      installationId: row.installation_id,
      appId: row.app_id,
      title: row.title,
      releaseId: row.release_id ?? null,
      generation: Number(row.generation),
      permissionsJson: row.permissions_json,
      pinned: row.pinned === 1,
      status: row.status,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  putInstallation({
    partitionKey,
    installationId,
    appId,
    title,
    releaseId = null,
    permissionsJson = '{}',
    pinned = false,
    status = 'active',
  }) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    const app = requireIdentifier(appId, 'appId')
    const titleStr = requireIdentifier(title, 'title', 256)
    const relId = releaseId === null || releaseId === undefined ? null : requireIdentifier(releaseId, 'releaseId')
    if (status !== 'active' && status !== 'archived') {
      throw new AppStoreError('INVALID_ARGUMENT', 'Invalid installation status')
    }
    const encodedPerms = encodeJsonPayload(permissionsJson, 'permissionsJson', 64 * 1024)
    const pinnedFlag = pinned ? 1 : 0

    return this.transaction(() => {
      const now = this.now()
      this.#ensureActivePartition(pKey, now)
      if (relId !== null) {
        const rel = this.db.prepare('SELECT release_id FROM app_releases WHERE release_id = ?').get(relId)
        if (!rel) throw new AppStoreError('NOT_FOUND', `Release ${relId} not found`)
      }
      const existing = this.db
        .prepare('SELECT generation FROM app_installations WHERE partition_key = ? AND installation_id = ?')
        .get(pKey, instId)
      if (existing) {
        this.db
          .prepare(
            `UPDATE app_installations
             SET app_id = ?, title = ?, release_id = ?, permissions_json = ?, pinned = ?, status = ?, updated_at = ?
             WHERE partition_key = ? AND installation_id = ?`,
          )
          .run(app, titleStr, relId, encodedPerms, pinnedFlag, status, now, pKey, instId)
      } else {
        this.db
          .prepare(
            `INSERT INTO app_installations
             (partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          )
          .run(pKey, instId, app, titleStr, relId, encodedPerms, pinnedFlag, status, now, now)
      }
      const row = this.db
        .prepare('SELECT * FROM app_installations WHERE partition_key = ? AND installation_id = ?')
        .get(pKey, instId)
      return this.#formatInstallation(row)
    })
  }

  getInstallation(partitionKey, installationId) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    this.#assertPartitionNotStashed(pKey)
    const row = this.db
      .prepare('SELECT * FROM app_installations WHERE partition_key = ? AND installation_id = ?')
      .get(pKey, instId)
    return this.#formatInstallation(row)
  }

  listInstallations(partitionKey, { includeArchived = false } = {}) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    this.#assertPartitionNotStashed(pKey)
    const sql = includeArchived
      ? 'SELECT * FROM app_installations WHERE partition_key = ? ORDER BY updated_at DESC, installation_id ASC'
      : `SELECT * FROM app_installations WHERE partition_key = ? AND status = 'active'
         ORDER BY updated_at DESC, installation_id ASC`
    return this.db.prepare(sql).all(pKey).map(row => this.#formatInstallation(row))
  }

  deleteInstallation(partitionKey, installationId) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      this.db
        .prepare('DELETE FROM app_outbox WHERE partition_key = ? AND installation_id = ?')
        .run(pKey, instId)
      const deleted = Number(
        this.db
          .prepare('DELETE FROM app_installations WHERE partition_key = ? AND installation_id = ?')
          .run(pKey, instId).changes,
      )
      return { deleted: deleted > 0 }
    })
  }

  #formatRecord(row) {
    if (!row) return null
    return {
      partitionKey: row.partition_key,
      installationId: row.installation_id,
      collection: row.collection,
      recordKey: row.record_key,
      valueJson: row.value_json ?? null,
      revision: Number(row.revision),
      deleted: row.deleted === 1,
      updatedAt: Number(row.updated_at),
    }
  }

  getRecord(partitionKey, installationId, collection, recordKey, { includeDeleted = false } = {}) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    const col = requireIdentifier(collection, 'collection')
    const recKey = requireIdentifier(recordKey, 'recordKey')
    this.#assertPartitionNotStashed(pKey)
    const row = this.db
      .prepare(
        `SELECT * FROM app_records
         WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?`,
      )
      .get(pKey, instId, col, recKey)
    if (!row) return null
    if (row.deleted === 1 && !includeDeleted) return null
    return this.#formatRecord(row)
  }

  listRecords(partitionKey, installationId, collection, { includeDeleted = false, limit = 500, offset = 0 } = {}) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    const col = requireIdentifier(collection, 'collection')
    const lim = requirePositiveInt(limit, 'limit', 2000)
    const off = requireNonNegativeInt(offset, 'offset')
    this.#assertPartitionNotStashed(pKey)
    const sql = includeDeleted
      ? `SELECT * FROM app_records
         WHERE partition_key = ? AND installation_id = ? AND collection = ?
         ORDER BY record_key ASC LIMIT ? OFFSET ?`
      : `SELECT * FROM app_records
         WHERE partition_key = ? AND installation_id = ? AND collection = ? AND deleted = 0
         ORDER BY record_key ASC LIMIT ? OFFSET ?`
    return this.db.prepare(sql).all(pKey, instId, col, lim, off).map(row => this.#formatRecord(row))
  }

  #insertOutboxInternal({ partitionKey, installationId, clientOpId, collection, recordKey, op, baseRevision, payloadJson, now }) {
    const opId = clientOpId ? requireIdentifier(clientOpId, 'clientOpId') : randomUUID()
    const existing = this.db
      .prepare('SELECT outbox_id FROM app_outbox WHERE partition_key = ? AND client_op_id = ?')
      .get(partitionKey, opId)
    if (existing) return Number(existing.outbox_id)
    const res = this.db
      .prepare(
        `INSERT INTO app_outbox
         (partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(partitionKey, installationId, opId, collection, recordKey, op, baseRevision, payloadJson, now, now)
    return Number(res.lastInsertRowid)
  }

  #applyWriteOp(pKey, instId, opInput, defaultEnqueueOutbox) {
    const opType = opInput.op === 'delete' ? 'delete' : 'put'
    const col = requireIdentifier(opInput.collection, 'collection')
    const recKey = requireIdentifier(opInput.recordKey, 'recordKey')
    const expected = requireOptionalRevision(opInput.expectedRevision)
    const enqueue = opInput.enqueueOutbox !== undefined ? Boolean(opInput.enqueueOutbox) : Boolean(defaultEnqueueOutbox)
    const valueJson = opType === 'put' ? encodeJsonPayload(opInput.valueJson, 'valueJson', MAX_RECORD_BYTES) : null
    const now = this.now()

    let nextRevision
    let baseRevision

    if (expected === 0) {
      baseRevision = 0
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO app_records
           (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(pKey, instId, col, recKey, valueJson, opType === 'delete' ? 1 : 0, now)
      if (Number(inserted.changes) !== 1) {
        throw new AppStoreError('CONFLICT', `Record ${col}/${recKey} already exists (expected revision 0)`)
      }
      nextRevision = 1
    } else if (expected !== null) {
      baseRevision = expected
      const updated = this.db
        .prepare(
          `UPDATE app_records
           SET value_json = ?, revision = revision + 1, deleted = ?, updated_at = ?
           WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ? AND revision = ?`,
        )
        .run(valueJson, opType === 'delete' ? 1 : 0, now, pKey, instId, col, recKey, expected)
      if (Number(updated.changes) !== 1) {
        throw new AppStoreError('CONFLICT', `Record ${col}/${recKey} revision conflict (expected ${expected})`)
      }
      nextRevision = expected + 1
    } else {
      const existing = this.db
        .prepare(
          `SELECT revision FROM app_records
           WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?`,
        )
        .get(pKey, instId, col, recKey)
      if (!existing) {
        baseRevision = 0
        nextRevision = 1
        this.db
          .prepare(
            `INSERT INTO app_records
             (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(pKey, instId, col, recKey, valueJson, opType === 'delete' ? 1 : 0, now)
      } else {
        baseRevision = Number(existing.revision)
        if (baseRevision >= MAX_SAFE_REVISION) {
          throw new AppStoreError('CONFLICT', 'Revision limit reached')
        }
        nextRevision = baseRevision + 1
        this.db
          .prepare(
            `UPDATE app_records
             SET value_json = ?, revision = ?, deleted = ?, updated_at = ?
             WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?`,
          )
          .run(valueJson, nextRevision, opType === 'delete' ? 1 : 0, now, pKey, instId, col, recKey)
      }
    }

    const changeRes = this.db
      .prepare(
        `INSERT INTO app_changes
         (partition_key, installation_id, collection, record_key, op, revision, value_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pKey, instId, col, recKey, opType, nextRevision, valueJson, now)

    let outboxId = null
    if (enqueue) {
      outboxId = this.#insertOutboxInternal({
        partitionKey: pKey,
        installationId: instId,
        clientOpId: opInput.clientOpId,
        collection: col,
        recordKey: recKey,
        op: opType,
        baseRevision,
        payloadJson: valueJson,
        now,
      })
    }

    return {
      partitionKey: pKey,
      installationId: instId,
      collection: col,
      recordKey: recKey,
      valueJson,
      revision: nextRevision,
      deleted: opType === 'delete',
      updatedAt: now,
      changeSeq: Number(changeRes.lastInsertRowid),
      outboxId,
    }
  }

  putRecord({
    partitionKey,
    installationId,
    collection,
    recordKey,
    valueJson,
    expectedRevision,
    enqueueOutbox = false,
    clientOpId,
  }) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      this.#assertInstallationExists(pKey, instId)
      return this.#applyWriteOp(
        pKey,
        instId,
        { op: 'put', collection, recordKey, valueJson, expectedRevision, enqueueOutbox, clientOpId },
        enqueueOutbox,
      )
    })
  }

  deleteRecord({
    partitionKey,
    installationId,
    collection,
    recordKey,
    expectedRevision,
    enqueueOutbox = false,
    clientOpId,
  }) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      this.#assertInstallationExists(pKey, instId)
      return this.#applyWriteOp(
        pKey,
        instId,
        { op: 'delete', collection, recordKey, expectedRevision, enqueueOutbox, clientOpId },
        enqueueOutbox,
      )
    })
  }

  batchWrite({ partitionKey, installationId, ops, enqueueOutbox = false }) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_BATCH_OPS) {
      throw new AppStoreError('INVALID_ARGUMENT', `ops must contain 1..${MAX_BATCH_OPS} operations`)
    }
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      this.#assertInstallationExists(pKey, instId)
      const results = []
      for (const op of ops) {
        if (!op || typeof op !== 'object' || (op.op !== 'put' && op.op !== 'delete')) {
          throw new AppStoreError('INVALID_ARGUMENT', 'Each batch op must specify op "put" or "delete"')
        }
        results.push(this.#applyWriteOp(pKey, instId, op, enqueueOutbox))
      }
      return results
    })
  }

  listChanges(partitionKey, { afterSeq = 0, limit = 100, installationId } = {}) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    const after = requireNonNegativeInt(afterSeq, 'afterSeq')
    const lim = requirePositiveInt(limit, 'limit', 1000)
    this.#assertPartitionNotStashed(pKey)
    let rows
    if (installationId !== undefined && installationId !== null) {
      const instId = requireIdentifier(installationId, 'installationId')
      rows = this.db
        .prepare(
          `SELECT * FROM app_changes
           WHERE partition_key = ? AND installation_id = ? AND seq > ?
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(pKey, instId, after, lim)
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM app_changes
           WHERE partition_key = ? AND seq > ?
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(pKey, after, lim)
    }
    return rows.map(row => ({
      seq: Number(row.seq),
      partitionKey: row.partition_key,
      installationId: row.installation_id,
      collection: row.collection,
      recordKey: row.record_key,
      op: row.op,
      revision: Number(row.revision),
      valueJson: row.value_json ?? null,
      createdAt: Number(row.created_at),
    }))
  }

  #formatOutbox(row) {
    return {
      outboxId: Number(row.outbox_id),
      partitionKey: row.partition_key,
      installationId: row.installation_id,
      clientOpId: row.client_op_id,
      collection: row.collection,
      recordKey: row.record_key,
      op: row.op,
      baseRevision: Number(row.base_revision),
      payloadJson: row.payload_json ?? null,
      status: row.status,
      attempts: Number(row.attempts),
      lastError: row.last_error ?? null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  enqueueOutbox({
    partitionKey,
    installationId,
    clientOpId,
    collection,
    recordKey,
    op,
    baseRevision = 0,
    payloadJson = null,
  }) {
    const pKey = requirePartitionKey(partitionKey)
    const instId = requireIdentifier(installationId, 'installationId')
    const col = requireIdentifier(collection, 'collection')
    const recKey = requireIdentifier(recordKey, 'recordKey')
    if (op !== 'put' && op !== 'delete') {
      throw new AppStoreError('INVALID_ARGUMENT', 'Invalid outbox op')
    }
    const base = requireNonNegativeInt(baseRevision, 'baseRevision')
    const payload =
      payloadJson === null || payloadJson === undefined
        ? null
        : encodeJsonPayload(payloadJson, 'payloadJson', MAX_RECORD_BYTES)

    return this.transaction(() => {
      const now = this.now()
      this.#assertPartitionNotStashed(pKey)
      this.#assertInstallationExists(pKey, instId)
      const outboxId = this.#insertOutboxInternal({
        partitionKey: pKey,
        installationId: instId,
        clientOpId,
        collection: col,
        recordKey: recKey,
        op,
        baseRevision: base,
        payloadJson: payload,
        now,
      })
      const row = this.db.prepare('SELECT * FROM app_outbox WHERE outbox_id = ?').get(outboxId)
      return this.#formatOutbox(row)
    })
  }

  peekOutbox(partitionKey, { limit = 50, installationId, includeFailed = true } = {}) {
    this.assertOpen()
    const pKey = requirePartitionKey(partitionKey)
    const lim = requirePositiveInt(limit, 'limit', 500)
    this.#assertPartitionNotStashed(pKey)
    const statusClause = includeFailed ? "status IN ('pending', 'failed')" : "status = 'pending'"
    let rows
    if (installationId !== undefined && installationId !== null) {
      const instId = requireIdentifier(installationId, 'installationId')
      rows = this.db
        .prepare(
          `SELECT * FROM app_outbox
           WHERE partition_key = ? AND installation_id = ? AND ${statusClause}
           ORDER BY outbox_id ASC LIMIT ?`,
        )
        .all(pKey, instId, lim)
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM app_outbox
           WHERE partition_key = ? AND ${statusClause}
           ORDER BY outbox_id ASC LIMIT ?`,
        )
        .all(pKey, lim)
    }
    return rows.map(row => this.#formatOutbox(row))
  }

  ackOutbox(partitionKey, outboxIds) {
    const pKey = requirePartitionKey(partitionKey)
    if (!Array.isArray(outboxIds)) {
      throw new AppStoreError('INVALID_ARGUMENT', 'outboxIds must be an array')
    }
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      let acked = 0
      const stmt = this.db.prepare('DELETE FROM app_outbox WHERE partition_key = ? AND outbox_id = ?')
      for (const rawId of outboxIds) {
        const id = requirePositiveInt(rawId, 'outboxId')
        acked += Number(stmt.run(pKey, id).changes)
      }
      return { acked }
    })
  }

  failOutbox(partitionKey, outboxId, errorMessage) {
    const pKey = requirePartitionKey(partitionKey)
    const id = requirePositiveInt(outboxId, 'outboxId')
    const message = typeof errorMessage === 'string' ? errorMessage.slice(0, 512) : 'Sync failed'
    return this.transaction(() => {
      this.#assertPartitionNotStashed(pKey)
      const now = this.now()
      const res = this.db
        .prepare(
          `UPDATE app_outbox
           SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
           WHERE partition_key = ? AND outbox_id = ?`,
        )
        .run(message, now, pKey, id)
      return { updated: Number(res.changes) === 1 }
    })
  }
}

function installAppHostBridge(trusted, electron = require('electron'), options = {}) {
  const { app, ipcMain } = electron
  const { buildProject } = require('./native-builder.cjs')
  let store

  function getStore() {
    if (!store) {
      const dbPath = options.dbPath || path.join(app.getPath('userData'), 'fioly-apps.db')
      store = new AppDataStore(dbPath)
    }
    return store
  }

  function closeStore() {
    if (store) {
      store.close()
      store = undefined
    }
  }

  app?.once?.('before-quit', closeStore)

  function handle(channel, operation) {
    ipcMain.handle(channel, (event, payload) => {
      if (!trusted(event)) throw new Error('拒绝未授权的宿主请求')
      return operation(payload ?? {})
    })
  }

  handle('app-data:put-release', payload => getStore().putRelease(payload))
  handle('app-data:get-release', payload => getStore().getRelease(payload.releaseId))
  handle('app-data:put-installation', payload => getStore().putInstallation(payload))
  handle('app-data:get-installation', payload => getStore().getInstallation(payload.partitionKey, payload.installationId))
  handle('app-data:list-installations', payload => getStore().listInstallations(payload.partitionKey, payload))
  handle('app-data:delete-installation', payload =>
    getStore().deleteInstallation(payload.partitionKey, payload.installationId),
  )
  handle('app-data:get-record', payload =>
    getStore().getRecord(payload.partitionKey, payload.installationId, payload.collection, payload.recordKey, payload),
  )
  handle('app-data:put-record', payload => getStore().putRecord(payload))
  handle('app-data:delete-record', payload => getStore().deleteRecord(payload))
  handle('app-data:list-records', payload =>
    getStore().listRecords(payload.partitionKey, payload.installationId, payload.collection, payload),
  )
  handle('app-data:batch-write', payload => getStore().batchWrite(payload))
  handle('app-data:list-changes', payload => getStore().listChanges(payload.partitionKey, payload))
  handle('app-data:enqueue-outbox', payload => getStore().enqueueOutbox(payload))
  handle('app-data:peek-outbox', payload => getStore().peekOutbox(payload.partitionKey, payload))
  handle('app-data:ack-outbox', payload => getStore().ackOutbox(payload.partitionKey, payload.outboxIds))
  handle('app-data:fail-outbox', payload => getStore().failOutbox(payload.partitionKey, payload.outboxId, payload.error))
  handle('app-data:get-partition', payload => getStore().getPartition(payload.partitionKey))
  handle('app-data:stash-revoked', payload => getStore().stashRevoked(payload.partitionKey, payload.reason))
  handle('app-data:restore-partition', payload => getStore().restorePartition(payload.partitionKey))
  handle('app-data:wipe-deleted', payload => getStore().wipeDeleted(payload.partitionKey))
  handle('app-builder:build', payload => buildProject(payload))

  return { getStore, closeStore }
}

module.exports = {
  AppDataStore,
  AppStoreError,
  MAX_BUNDLE_BYTES,
  MAX_RECORD_BYTES,
  PERSONAL_PARTITION,
  installAppHostBridge,
  partitionKeyForAccount,
  sha256Hex,
}
