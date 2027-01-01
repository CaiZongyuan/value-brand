import {
  formatSqlGateQuery,
  prepareSelectWithLimit,
  validateSerializedDuckDbAst,
  type SqlGatePolicy,
  type SqlGateResult,
} from './sql-gate'

export interface LocalSqlColumn {
  name: string
  type: string
}

export interface LocalSqlQueryResult {
  columns: LocalSqlColumn[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
  elapsedMs: number
  executedLocally: true
  sql: string
  referencedTables: string[]
}

export interface RunQueryOptions {
  signal?: AbortSignal
  timeoutMs?: number
  maxRows?: number
  allowedTables?: readonly string[]
}

export interface DuckDbPreparedLike {
  query(...params: unknown[]): Promise<ArrowTableLike>
  close(): Promise<void>
}

export interface ArrowFieldLike {
  name: string
  type?: { toString(): string } | string
}

export interface ArrowTableLike {
  schema?: { fields: readonly ArrowFieldLike[] }
  toArray(): readonly unknown[]
}

export interface DuckDbConnectionLike {
  query(text: string): Promise<ArrowTableLike>
  prepare(text: string): Promise<DuckDbPreparedLike>
  insertArrowFromIPCStream(buffer: Uint8Array, options: { name: string; create?: boolean; schema?: string }): Promise<void>
  close(): Promise<void>
}

export interface DuckDbWorkerHandle {
  worker: { terminate(): void }
  conn: DuckDbConnectionLike
  close?: () => Promise<void>
}

export interface BootLockedDuckDbOptions {
  wasmUrl?: string
  workerUrl?: string
  extensionRepoUrl: string
  defaultTimeoutMs?: number
  defaultMaxRows?: number
  gatePolicy?: Omit<SqlGatePolicy, 'allowedTables'>
  runtimeFactory?: () => Promise<DuckDbWorkerHandle>
}

export class SqlGateBlockedError extends Error {
  readonly code: NonNullable<SqlGateResult['code']>
  readonly gateResult: SqlGateResult

  constructor(result: SqlGateResult) {
    super(result.reason ?? 'SQL query blocked by AST safety gate.')
    this.name = 'SqlGateBlockedError'
    this.code = result.code ?? 'FORBIDDEN_NODE_TYPE'
    this.gateResult = result
  }
}

export class SqlQueryAbortedError extends Error {
  constructor(message = 'SQL query was aborted and the worker was terminated.') {
    super(message)
    this.name = 'AbortError'
  }
}

export class SqlQueryTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`SQL query exceeded timeout of ${timeoutMs}ms and the worker was terminated.`)
    this.name = 'SqlQueryTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

const SAFE_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/

export function assertValidTableName(tableName: string): string {
  if (!SAFE_TABLE_NAME_RE.test(tableName)) {
    throw new Error(`Invalid analytics table name "${tableName}". Expected ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.`)
  }
  return tableName
}

function escapeSqlLiteral(value: string): string {
  if (/[\0\r\n;]/.test(value)) {
    throw new Error('extensionRepoUrl contains forbidden control characters or semicolons.')
  }
  return `'${value.replaceAll("'", "''")}'`
}

export function buildBootLockdownStatements(extensionRepoUrl: string): readonly string[] {
  const trimmed = extensionRepoUrl.trim()
  if (!trimmed) {
    throw new Error('extensionRepoUrl must be a non-empty self-hosted URL.')
  }
  return [
    `SET custom_extension_repository = ${escapeSqlLiteral(trimmed)};`,
    'INSTALL json;',
    'LOAD json;',
    'SET enable_external_access = false;',
    'SET autoinstall_known_extensions = false;',
    'SET autoload_known_extensions = false;',
    'SET lock_configuration = true;',
  ]
}

function normalizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(value)
    }
    return value.toString()
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Array.from(value)
  if (typeof value === 'object' && 'toJSON' in value && typeof (value as { toJSON: () => unknown }).toJSON === 'function') {
    return normalizeCellValue((value as { toJSON: () => unknown }).toJSON())
  }
  return value
}

function extractArrowRows(table: ArrowTableLike): { columns: LocalSqlColumn[]; rows: Record<string, unknown>[] } {
  const fields = table.schema?.fields ?? []
  const columns: LocalSqlColumn[] = fields.map((field) => ({
    name: field.name,
    type: typeof field.type === 'string' ? field.type : field.type?.toString() ?? 'unknown',
  }))

  const rawArray = table.toArray()
  const rows: Record<string, unknown>[] = []
  for (const item of rawArray) {
    const record: Record<string, unknown> = {}
    const plain =
      item && typeof item === 'object' && 'toJSON' in item && typeof (item as { toJSON: () => unknown }).toJSON === 'function'
        ? ((item as { toJSON: () => unknown }).toJSON() as Record<string, unknown>)
        : ((item ?? {}) as Record<string, unknown>)

    if (columns.length > 0) {
      for (const col of columns) {
        record[col.name] = normalizeCellValue(plain[col.name])
      }
    } else {
      for (const [key, val] of Object.entries(plain)) {
        record[key] = normalizeCellValue(val)
      }
    }
    rows.push(record)
  }

  if (columns.length === 0 && rows.length > 0) {
    for (const key of Object.keys(rows[0])) {
      columns.push({ name: key, type: 'unknown' })
    }
  }

  return { columns, rows }
}

function extractAstJsonString(table: ArrowTableLike): string {
  const rows = table.toArray()
  if (rows.length === 0) {
    throw new Error('json_serialize_sql returned no rows.')
  }
  const first = rows[0]
  const plain =
    first && typeof first === 'object' && 'toJSON' in first && typeof (first as { toJSON: () => unknown }).toJSON === 'function'
      ? ((first as { toJSON: () => unknown }).toJSON() as Record<string, unknown>)
      : ((first ?? {}) as Record<string, unknown>)
  const firstValue = Object.values(plain)[0]
  if (typeof firstValue !== 'string') {
    throw new Error('json_serialize_sql did not return a JSON string.')
  }
  return firstValue
}

async function createDefaultEhWorkerHandle(options: BootLockedDuckDbOptions): Promise<DuckDbWorkerHandle> {
  if (typeof Worker === 'undefined') {
    throw new Error('Web Worker API is unavailable in this environment.')
  }
  const duckdb = await import('@duckdb/duckdb-wasm')
  const workerUrl = options.workerUrl ?? '/assets/duckdb/duckdb-browser-eh.worker.js'
  const wasmUrl = options.wasmUrl ?? '/assets/duckdb/duckdb-eh.wasm'
  const worker = new Worker(workerUrl)
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker)
  // Single-threaded duckdb-eh.wasm runs with crossOriginIsolated === false (no COOP/COEP required).
  await db.instantiate(wasmUrl, null)
  const conn = await db.connect()
  return {
    worker,
    conn: conn as unknown as DuckDbConnectionLike,
    close: async () => {
      try {
        await conn.close()
      } catch {
        // Ignore cleanup errors during forced shutdown.
      }
      try {
        await db.terminate()
      } catch {
        // Ignore cleanup errors during forced shutdown.
      }
    },
  }
}

export class BootLockedDuckDbClient {
  private readonly options: BootLockedDuckDbOptions
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxRows: number
  private readonly registeredTables = new Map<string, Uint8Array>()
  private handle: DuckDbWorkerHandle | null = null
  private bootPromise: Promise<DuckDbWorkerHandle> | null = null
  private queryQueue: Promise<unknown> = Promise.resolve()
  private disposed = false
  private generation = 0

  constructor(options: BootLockedDuckDbOptions) {
    this.options = options
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    this.defaultMaxRows = options.defaultMaxRows ?? 1_000
  }

  listRegisteredTables(): string[] {
    return [...this.registeredTables.keys()]
  }

  isActive(): boolean {
    return this.handle !== null
  }

  async registerArrowIpcTable(tableName: string, ipcBytes: Uint8Array): Promise<void> {
    if (this.disposed) {
      throw new Error('BootLockedDuckDbClient has been disposed.')
    }
    const validName = assertValidTableName(tableName)
    const copy = new Uint8Array(ipcBytes)
    this.registeredTables.set(validName, copy)

    if (this.handle) {
      await this.ingestTableOnHandle(this.handle, validName, copy)
    }
  }

  unregisterTable(tableName: string): void {
    this.registeredTables.delete(tableName)
  }

  async runQuery(sql: string, options?: RunQueryOptions): Promise<LocalSqlQueryResult> {
    if (this.disposed) {
      throw new Error('BootLockedDuckDbClient has been disposed.')
    }
    if (options?.signal?.aborted) {
      throw new SqlQueryAbortedError()
    }

    const executeTask = () => this.executeQueryWithRace(sql, options)
    const queued = this.queryQueue.then(executeTask, executeTask)
    this.queryQueue = queued.then(
      () => undefined,
      () => undefined,
    )
    return queued
  }

  dispose(): void {
    this.disposed = true
    this.killActiveWorker()
    this.registeredTables.clear()
  }

  private killActiveWorker(): void {
    this.generation += 1
    const active = this.handle
    this.handle = null
    this.bootPromise = null
    if (active) {
      try {
        active.worker.terminate()
      } catch {
        // Ignore termination errors if worker already stopped.
      }
    }
  }

  private async ingestTableOnHandle(handle: DuckDbWorkerHandle, tableName: string, ipcBytes: Uint8Array): Promise<void> {
    await handle.conn.query(`DROP TABLE IF EXISTS "${tableName}"`)
    await handle.conn.insertArrowFromIPCStream(ipcBytes, { name: tableName, create: true })
  }

  private async ensureBooted(): Promise<DuckDbWorkerHandle> {
    if (this.handle) return this.handle
    if (this.bootPromise) return this.bootPromise

    const bootGen = this.generation
    const bootTask = (async () => {
      const factory = this.options.runtimeFactory ?? (() => createDefaultEhWorkerHandle(this.options))
      const handle = await factory()
      if (this.disposed || bootGen !== this.generation) {
        handle.worker.terminate()
        throw new SqlQueryAbortedError('Worker was terminated during boot.')
      }

      const repoUrl =
        this.options.extensionRepoUrl.startsWith('/') &&
        typeof globalThis.location?.origin === 'string' &&
        globalThis.location.origin.startsWith('http')
          ? `${globalThis.location.origin}${this.options.extensionRepoUrl}`
          : this.options.extensionRepoUrl
      const statements = buildBootLockdownStatements(repoUrl)
      for (const stmt of statements) {
        await handle.conn.query(stmt)
      }

      for (const [tableName, bytes] of this.registeredTables.entries()) {
        await this.ingestTableOnHandle(handle, tableName, bytes)
      }

      if (this.disposed || bootGen !== this.generation) {
        handle.worker.terminate()
        throw new SqlQueryAbortedError('Worker was terminated during lockdown.')
      }

      this.handle = handle
      return handle
    })()

    this.bootPromise = bootTask.catch((err) => {
      if (this.bootPromise === bootTask) this.bootPromise = null
      throw err
    })
    return this.bootPromise
  }

  private async executeQueryWithRace(sql: string, options?: RunQueryOptions): Promise<LocalSqlQueryResult> {
    const signal = options?.signal
    if (signal?.aborted) {
      throw new SqlQueryAbortedError()
    }

    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs
    const maxRows = options?.maxRows ?? this.defaultMaxRows
    const allowedTables = options?.allowedTables ?? this.listRegisteredTables()
    const startedAt = performance.now()

    let settled = false
    let timerId: ReturnType<typeof setTimeout> | undefined

    return new Promise<LocalSqlQueryResult>((resolve, reject) => {
      const cleanup = () => {
        if (timerId !== undefined) {
          clearTimeout(timerId)
          timerId = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }

      // Single-threaded Wasm blocks conn.cancelSent() and leaves promises unsettled after terminate().
      const abortAndTerminate = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.killActiveWorker()
        reject(error)
      }

      const onAbort = () => {
        abortAndTerminate(new SqlQueryAbortedError())
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timerId = setTimeout(() => {
          abortAndTerminate(new SqlQueryTimeoutError(timeoutMs))
        }, timeoutMs)
      }

      ;(async () => {
        const handle = await this.ensureBooted()
        if (settled) return

        const gateQuery = formatSqlGateQuery(sql)
        const prep = await handle.conn.prepare(gateQuery)
        let astJson: string
        try {
          const astTable = await prep.query(sql)
          astJson = extractAstJsonString(astTable)
        } finally {
          await prep.close().catch(() => undefined)
        }

        if (settled) return

        const gateResult = validateSerializedDuckDbAst(astJson, {
          ...this.options.gatePolicy,
          allowedTables,
        })
        if (!gateResult.ok) {
          throw new SqlGateBlockedError(gateResult)
        }

        const wrappedSql = prepareSelectWithLimit(sql, maxRows)
        const resultTable = await handle.conn.query(wrappedSql)
        if (settled) return

        const { columns, rows } = extractArrowRows(resultTable)
        const truncated = rows.length > maxRows
        const finalRows = truncated ? rows.slice(0, maxRows) : rows
        const elapsedMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100)

        settled = true
        cleanup()
        resolve({
          columns,
          rows: finalRows,
          rowCount: finalRows.length,
          truncated,
          elapsedMs,
          executedLocally: true,
          sql,
          referencedTables: gateResult.referencedTables,
        })
      })().catch((err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }
}

export function createBootLockedDuckDbClient(options: BootLockedDuckDbOptions): BootLockedDuckDbClient {
  return new BootLockedDuckDbClient(options)
}
