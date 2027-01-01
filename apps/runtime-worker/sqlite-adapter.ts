import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { validateSqliteSchemaPrefix } from '@earendil-works/chord/sqlite'
import type { Storage } from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import type { DetectedRuntime, SqliteBackendKind, WorkerRuntimePreference } from './protocol.ts'

const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const STATEMENT_CACHE_LIMIT = 256

export interface RuntimeInfo {
  runtime: DetectedRuntime
  runtimeVersion: string
  preference: WorkerRuntimePreference | 'auto'
  sqliteBackend: SqliteBackendKind
}

export interface WorkerSqliteOptions {
  readonly prefix?: string
  readonly mode?: 'read-write' | 'read-only'
  readonly walAutoCheckpointPages?: number
  readonly busyTimeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface FinalizableStatement {
  finalize?: () => void
}

interface BunSqliteStatementLike extends FinalizableStatement {
  run(...params: SqliteValue[]): { changes?: number | bigint }
  get(...params: SqliteValue[]): unknown
  all(...params: SqliteValue[]): unknown[]
}

interface BunSqliteDatabaseLike {
  exec(sql: string): void
  prepare(sql: string): BunSqliteStatementLike
  close(): void
}

interface BunSqliteModule {
  Database: new (path: string, options?: { readonly?: boolean; create?: boolean }) => BunSqliteDatabaseLike
}

export function detectRuntime(): { runtime: DetectedRuntime; runtimeVersion: string } {
  const bunVersion = (process.versions as Record<string, string | undefined>).bun
  if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' || typeof bunVersion === 'string') {
    return { runtime: 'bun', runtimeVersion: bunVersion ?? process.version }
  }
  return { runtime: 'node', runtimeVersion: process.versions.node }
}

export function resolveRuntimePreference(
  env: NodeJS.ProcessEnv = process.env,
): WorkerRuntimePreference | 'auto' {
  const raw = env.PI_WORKER_RUNTIME?.trim().toLowerCase()
  if (raw === 'node' || raw === 'bun' || raw === 'binary') return raw
  return 'auto'
}

/**
 * Selects the SQLite backend for durable checkpoints:
 * - Default (`auto` or `PI_WORKER_RUNTIME=node`): `node:sqlite` (`openNodeSqliteStorage`).
 * - Opt-in `PI_WORKER_RUNTIME=bun` or `PI_WORKER_RUNTIME=binary` when running under Bun:
 *   uses native `bun:sqlite` with explicit statement finalization so Bun's `node:sqlite`
 *   `close()` handle retention bug is mitigated cleanly.
 */
export function selectSqliteBackend(env: NodeJS.ProcessEnv = process.env): SqliteBackendKind {
  const { runtime } = detectRuntime()
  const preference = resolveRuntimePreference(env)
  if (runtime === 'bun' && (preference === 'bun' || preference === 'binary')) {
    return 'bun:sqlite'
  }
  return 'node:sqlite'
}

export function getRuntimeInfo(env: NodeJS.ProcessEnv = process.env): RuntimeInfo {
  const { runtime, runtimeVersion } = detectRuntime()
  const preference = resolveRuntimePreference(env)
  const sqliteBackend = selectSqliteBackend(env)
  return { runtime, runtimeVersion, preference, sqliteBackend }
}

/**
 * Explicitly finalizes a single SQLite statement if supported (e.g. `bun:sqlite`).
 * Swallows already-finalized errors so cleanup is always idempotent.
 */
export function finalizeStatement(statement: FinalizableStatement | undefined): boolean {
  if (!statement || typeof statement.finalize !== 'function') return false
  try {
    statement.finalize()
    return true
  } catch {
    return false
  }
}

/**
 * Explicitly finalizes all cached statements before closing a database handle,
 * preventing file-descriptor retention on Windows/Unix under Bun.
 */
export function finalizeStatements(
  statements: Map<string, FinalizableStatement> | Iterable<FinalizableStatement>,
): number {
  let finalized = 0
  if (statements instanceof Map) {
    for (const stmt of statements.values()) {
      if (finalizeStatement(stmt)) finalized++
    }
    statements.clear()
    return finalized
  }
  for (const stmt of statements) {
    if (finalizeStatement(stmt)) finalized++
  }
  return finalized
}

const ignore = () => {}

class SerialOperationQueue {
  private tail: Promise<void> = Promise.resolve()
  private pending = 0

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation)
    try {
      return Promise.resolve(operation())
    } catch (error) {
      return Promise.reject(error)
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation)
    this.pending++
    let releaseBarrier!: () => void
    const barrier = new Promise<void>(resolve => {
      releaseBarrier = resolve
    })
    this.tail = barrier
    let started: Promise<T>
    try {
      started = operation()
    } catch (error) {
      started = Promise.reject(error)
    }
    return started.finally(() => {
      this.pending--
      releaseBarrier()
    })
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending++
    const settled = this.tail.then(operation).finally(() => {
      this.pending--
    })
    this.tail = settled.then(ignore, ignore)
    return settled
  }
}

abstract class BunSqliteExecutor implements SqliteExecutor {
  protected readonly database: BunSqliteDatabaseLike
  protected readonly statements: Map<string, BunSqliteStatementLike>

  constructor(database: BunSqliteDatabaseLike, statements: Map<string, BunSqliteStatementLike>) {
    this.database = database
    this.statements = statements
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.exec(sql)
    })
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...params)
    })
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => Number(this.statement(sql).run(...params)?.changes ?? 0))
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => {
      const row = this.statement(sql).get(...params)
      // bun:sqlite returns null on empty lookup; chord's SqliteDatabase contract expects undefined.
      return (row === null || row === undefined ? undefined : row) as T | undefined
    })
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => this.statement(sql).all(...params) as T[])
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>

  private statement(sql: string): BunSqliteStatementLike {
    const statements = this.statements
    let statement = statements.get(sql)
    if (statement !== undefined) {
      if (statements.size > STATEMENT_CACHE_LIMIT / 2) {
        statements.delete(sql)
        statements.set(sql, statement)
      }
      return statement
    }
    statement = this.database.prepare(sql)
    statements.set(sql, statement)
    if (statements.size > STATEMENT_CACHE_LIMIT) {
      const oldestKey = statements.keys().next().value
      if (oldestKey !== undefined) {
        const evicted = statements.get(oldestKey)
        statements.delete(oldestKey)
        finalizeStatement(evicted)
      }
    }
    return statement
  }
}

class BunSqliteTransaction extends BunSqliteExecutor {
  private readonly scope: { active: boolean }

  constructor(
    database: BunSqliteDatabaseLike,
    statements: Map<string, BunSqliteStatementLike>,
    scope: { active: boolean },
  ) {
    super(database, statements)
    this.scope = scope
  }

  protected async runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active) throw new Error('SQLite transaction handle is no longer active')
    return operation()
  }
}

/**
 * `SqliteDatabase` adapter backed by `bun:sqlite` with explicit statement finalization
 * on cache eviction and `close()`.
 */
export class BunSqliteDatabase extends BunSqliteExecutor implements SqliteDatabase {
  private readonly access = new SerialOperationQueue()
  private readonly mode: 'read-write' | 'read-only'
  private closed = false

  constructor(database: BunSqliteDatabaseLike, mode: 'read-write' | 'read-only' = 'read-write') {
    super(database, new Map())
    this.mode = mode
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.exec(this.mode === 'read-only' ? 'BEGIN' : 'BEGIN IMMEDIATE')
      const scope = { active: true }
      try {
        const result = await callback(new BunSqliteTransaction(this.database, this.statements, scope))
        scope.active = false
        this.database.exec('COMMIT')
        return result
      } catch (error) {
        scope.active = false
        try {
          this.database.exec('ROLLBACK')
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'SQLite transaction failed and rollback failed')
        }
        throw error
      }
    })
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return
      this.closed = true
      finalizeStatements(this.statements)
      try {
        if (this.mode === 'read-write') {
          this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        }
      } finally {
        this.database.close()
      }
    })
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(operation)
  }
}

async function openBunSqliteStorage(
  path: string,
  options: WorkerSqliteOptions = {},
): Promise<Storage> {
  const { prefix, mode = 'read-write', walAutoCheckpointPages, busyTimeoutMs } = options
  if (prefix !== undefined) validateSqliteSchemaPrefix(prefix)

  const checkpointPages = walAutoCheckpointPages ?? DEFAULT_WAL_AUTO_CHECKPOINT_PAGES
  const timeout = busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS

  // Indirect specifier keeps node24 bundlers from resolving `bun:sqlite` statically.
  const specifier = 'bun:' + 'sqlite'
  const mod = (await import(specifier)) as BunSqliteModule

  if (mode === 'read-only') {
    const db = new mod.Database(path, { readonly: true, create: false })
    const adapter = new BunSqliteDatabase(db, 'read-only')
    await adapter.exec(`PRAGMA busy_timeout = ${timeout}`)
    return SqliteStorage.open(adapter, { prefix })
  }

  if (path !== ':memory:') {
    await mkdir(dirname(path), { recursive: true })
  }
  const db = new mod.Database(path, { create: true })
  const adapter = new BunSqliteDatabase(db, 'read-write')
  try {
    await adapter.exec(`PRAGMA busy_timeout = ${timeout}`)
    await adapter.exec('PRAGMA journal_mode = WAL')
    await adapter.exec('PRAGMA synchronous = NORMAL')
    await adapter.exec(`PRAGMA wal_autocheckpoint = ${checkpointPages}`)
    return await SqliteStorage.open(adapter, { prefix })
  } catch (error) {
    await adapter.close().catch(() => undefined)
    throw error
  }
}

export async function openWorkerSqliteStorage(
  path: string,
  options: WorkerSqliteOptions = {},
): Promise<{ storage: Storage; backend: SqliteBackendKind }> {
  const backend = selectSqliteBackend(options.env)
  if (backend === 'bun:sqlite') {
    const storage = await openBunSqliteStorage(path, options)
    return { storage, backend }
  }
  const storage = await openNodeSqliteStorage(path, {
    prefix: options.prefix,
    mode: options.mode,
    walAutoCheckpointPages: options.walAutoCheckpointPages,
    busyTimeoutMs: options.busyTimeoutMs,
  })
  return { storage, backend }
}
