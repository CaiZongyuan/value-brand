import { CURRENT_SDK_VERSION, isPlainObject, isSafeName, type AppIdentity } from './manifest.ts'

export const LEGACY_LIST_MAX_RECORDS = 500
export const LEGACY_LIST_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_LIST_PAGE_SIZE = 100

export type AppRecord<T = unknown> = {
  id: string
  collection: string
  /** Arbitrary JSON value (plain object, array, string, number, boolean, or null). */
  body: T
  version: number
  createdAt: number
  updatedAt: number
}

export type DbListOptions = {
  limit?: number
  cursor?: string
  prefix?: string
}

export type DbListResult<T = unknown> = {
  items: AppRecord<T>[]
  nextCursor: string | null
  truncated: boolean
}

export type DbUpdateOptions = {
  /** Must be true to overwrite a non-object body (e.g. array/primitive) or replace with a non-object value. */
  replace?: boolean
  expectedVersion?: number
}

export type DbBatchOp =
  | { op: 'insert'; collection: string; id?: string; body: unknown }
  | { op: 'put'; collection: string; id: string; body: unknown }
  | { op: 'update'; collection: string; id: string; patch: unknown; replace?: boolean; expectedVersion?: number }
  | { op: 'delete'; collection: string; id: string }

export type DbBatchResult = {
  results: Array<AppRecord | boolean>
}

export type DbChangeEvent<T = unknown> = {
  seq: number
  collection: string
  recordId: string
  kind: 'insert' | 'update' | 'delete'
  version: number
  timestamp: number
  body?: T
}

export type AppInfo = Readonly<
  Partial<AppIdentity> & {
    appId: string
    releaseId: string
    version: number
    sdkVersion: number
    installationId: string
    theme: 'light' | 'dark'
    preview: boolean
  }
>

export type AppDbClient = Readonly<{
  get<T = unknown>(collection: string, id: string): Promise<AppRecord<T> | null>
  list<T = unknown>(collection: string, options?: DbListOptions): Promise<DbListResult<T>>
  insert<T = unknown>(collection: string, id: string, body: T): Promise<AppRecord<T>>
  insert<T = unknown>(collection: string, body: T): Promise<AppRecord<T>>
  update<T = unknown>(collection: string, id: string, patch: unknown, options?: DbUpdateOptions): Promise<AppRecord<T>>
  delete(collection: string, id: string): Promise<boolean>
  batch(ops: DbBatchOp[]): Promise<DbBatchResult>
  subscribe<T = unknown>(collection: string, listener: (event: DbChangeEvent<T>) => void): () => void
}>

export type AppFilesClient = Readonly<{
  list(prefix?: string): Promise<string[]>
  read(path: string): Promise<string | null>
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
}>

export type AppActionClient = Readonly<{
  invoke<T = unknown>(name: string, input?: unknown): Promise<T>
}>

export type AppClient = Readonly<{
  info: AppInfo
  db: AppDbClient
  files: AppFilesClient
  action: AppActionClient
}>

export type FiolyClient = Readonly<{
  theme: 'light' | 'dark'
  preview: boolean
  state: Readonly<{
    get(): Promise<Record<string, unknown>>
    set(value: Record<string, unknown>): Promise<void>
  }>
  db: Readonly<{
    get<T = unknown>(table: string, key: string): Promise<T | null>
    put(table: string, key: string, value: unknown): Promise<void>
    remove(table: string, key: string): Promise<void>
    delete(table: string, key: string): Promise<void>
    list<T = unknown>(table: string): Promise<Array<{ key: string; value: T }>>
  }>
  files: Readonly<{
    list(): Promise<string[]>
    read(path: string): Promise<string | null>
    write(path: string, content: string): Promise<void>
    remove(path: string): Promise<void>
  }>
  server<T = unknown>(name: string, input?: unknown): Promise<T>
  plugin<T = unknown>(name: string, input?: unknown): Promise<T>
  app: AppClient
}>

/**
 * Low-level RPC transport implemented by the host bridge or runtime store adapter.
 */
export type AppSdkTransport = {
  call<T = unknown>(op: string, ...args: unknown[]): Promise<T>
  subscribe?(collection: string, listener: (event: DbChangeEvent) => void): () => void
}

const utf8Encoder = new TextEncoder()

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

function assertSafeCollection(collection: string): void {
  if (!isSafeName(collection)) {
    throw new Error(`Invalid collection name: ${String(collection)}`)
  }
}

function assertSafeId(id: string): void {
  if (!isSafeName(id)) {
    throw new Error(`Invalid record id: ${String(id)}`)
  }
}

/**
 * Validates that a partial merge update only applies plain-object patches onto plain-object bodies,
 * unless `{ replace: true }` is explicitly set.
 */
export function applyRecordUpdate(existingBody: unknown, patch: unknown, options?: DbUpdateOptions): unknown {
  if (options?.replace === true) {
    return patch
  }
  if (!isPlainObject(existingBody)) {
    throw new Error('Cannot apply partial update to a non-object record body; pass { replace: true } to overwrite.')
  }
  if (!isPlainObject(patch)) {
    throw new Error('Partial update patch must be a plain JSON object; pass { replace: true } to replace with a non-object value.')
  }
  const merged: Record<string, unknown> = Object.assign({}, existingBody)
  for (const key of Object.keys(patch)) {
    if (!isSafeName(key)) throw new Error(`Forbidden property name in patch: ${key}`)
    merged[key] = patch[key]
  }
  return merged
}

/**
 * Creates the unified `window.app` client API and the 100% backwards-compatible `window.fioly` shim.
 */
export function createAppSdk(
  transport: AppSdkTransport,
  infoInput: {
    appId?: string
    releaseId?: string
    version?: number
    sdkVersion?: number
    installationId?: string
    spaceId?: string
    draftId?: string
    theme?: 'light' | 'dark'
    preview?: boolean
  } = {},
  options: {
    legacyListPageSize?: number
    legacyListMaxRecords?: number
    legacyListMaxBytes?: number
  } = {},
): { app: AppClient; fioly: FiolyClient } {
  const pageSize = Math.max(1, Math.min(options.legacyListPageSize ?? DEFAULT_LIST_PAGE_SIZE, LEGACY_LIST_MAX_RECORDS))
  const maxLegacyRecords = Math.min(options.legacyListMaxRecords ?? LEGACY_LIST_MAX_RECORDS, LEGACY_LIST_MAX_RECORDS)
  const maxLegacyBytes = Math.min(options.legacyListMaxBytes ?? LEGACY_LIST_MAX_BYTES, LEGACY_LIST_MAX_BYTES)

  const info: AppInfo = Object.freeze({
    appId: infoInput.appId ?? 'local',
    releaseId: infoInput.releaseId ?? 'local-v1',
    version: infoInput.version ?? 1,
    sdkVersion: infoInput.sdkVersion ?? CURRENT_SDK_VERSION,
    installationId: infoInput.installationId ?? 'local-install',
    ...(infoInput.spaceId ? { spaceId: infoInput.spaceId } : {}),
    ...(infoInput.draftId ? { draftId: infoInput.draftId } : {}),
    theme: infoInput.theme === 'dark' ? 'dark' : 'light',
    preview: Boolean(infoInput.preview),
  })

  const db: AppDbClient = Object.freeze({
    async get<T = unknown>(collection: string, id: string): Promise<AppRecord<T> | null> {
      assertSafeCollection(collection)
      assertSafeId(id)
      return transport.call<AppRecord<T> | null>('app.db.get', collection, id)
    },

    async list<T = unknown>(collection: string, listOptions?: DbListOptions): Promise<DbListResult<T>> {
      assertSafeCollection(collection)
      if (listOptions === undefined) return transport.call<DbListResult<T>>('app.db.list', collection)
      return transport.call<DbListResult<T>>('app.db.list', collection, listOptions)
    },

    async insert<T = unknown>(collection: string, idOrBody: string | T, maybeBody?: T): Promise<AppRecord<T>> {
      assertSafeCollection(collection)
      if (arguments.length >= 3) {
        assertSafeId(idOrBody as string)
        return transport.call<AppRecord<T>>('app.db.insert', collection, idOrBody, maybeBody)
      }
      return transport.call<AppRecord<T>>('app.db.insert', collection, idOrBody)
    },

    async update<T = unknown>(
      collection: string,
      id: string,
      patch: unknown,
      updateOptions?: DbUpdateOptions,
    ): Promise<AppRecord<T>> {
      assertSafeCollection(collection)
      assertSafeId(id)
      if (!updateOptions?.replace && !isPlainObject(patch)) {
        throw new Error('Partial update patch must be a plain JSON object; pass { replace: true } to replace with a non-object value.')
      }
      if (updateOptions === undefined) return transport.call<AppRecord<T>>('app.db.update', collection, id, patch)
      return transport.call<AppRecord<T>>('app.db.update', collection, id, patch, updateOptions)
    },

    async delete(collection: string, id: string): Promise<boolean> {
      assertSafeCollection(collection)
      assertSafeId(id)
      return transport.call<boolean>('app.db.delete', collection, id)
    },

    async batch(ops: DbBatchOp[]): Promise<DbBatchResult> {
      if (!Array.isArray(ops)) throw new Error('batch ops must be an array')
      for (const op of ops) {
        if (!op || typeof op !== 'object') throw new Error('Invalid batch op')
        assertSafeCollection(op.collection)
        if ('id' in op && op.id !== undefined) assertSafeId(op.id)
        if (op.op === 'update' && !op.replace && !isPlainObject(op.patch)) {
          throw new Error('Partial update patch must be a plain JSON object; pass { replace: true } to replace with a non-object value.')
        }
      }
      return transport.call<DbBatchResult>('app.db.batch', ops)
    },

    subscribe<T = unknown>(collection: string, listener: (event: DbChangeEvent<T>) => void): () => void {
      assertSafeCollection(collection)
      if (typeof listener !== 'function') throw new Error('subscribe listener must be a function')
      if (transport.subscribe) {
        return transport.subscribe(collection, listener as (event: DbChangeEvent) => void)
      }
      let active = true
      const subId = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      void transport.call('app.db.subscribe', collection, subId).catch(() => {})
      return () => {
        if (!active) return
        active = false
        void transport.call('app.db.unsubscribe', subId).catch(() => {})
      }
    },
  })

  const files: AppFilesClient = Object.freeze({
    async list(prefix?: string): Promise<string[]> {
      if (prefix === undefined) return transport.call<string[]>('app.files.list')
      return transport.call<string[]>('app.files.list', prefix)
    },
    async read(path: string): Promise<string | null> {
      return transport.call<string | null>('app.files.read', path)
    },
    async write(path: string, content: string): Promise<void> {
      await transport.call('app.files.write', path, content)
    },
    async remove(path: string): Promise<void> {
      await transport.call('app.files.remove', path)
    },
  })

  const action: AppActionClient = Object.freeze({
    async invoke<T = unknown>(name: string, input?: unknown): Promise<T> {
      return transport.call<T>('app.action.invoke', name, input === undefined ? null : input)
    },
  })

  const app: AppClient = Object.freeze({ info, db, files, action })

  const fiolyState = Object.freeze({
    async get(): Promise<Record<string, unknown>> {
      const record = await db.get<Record<string, unknown>>('__state', 'root')
      if (!record || !isPlainObject(record.body)) return {}
      return record.body
    },
    async set(value: Record<string, unknown>): Promise<void> {
      if (!isPlainObject(value)) throw new Error('fioly.state.set requires a plain object')
      await transport.call('app.db.put', '__state', 'root', value)
    },
  })

  const fiolyDb = Object.freeze({
    async get<T = unknown>(table: string, key: string): Promise<T | null> {
      assertSafeCollection(table)
      assertSafeId(key)
      const record = await db.get<T>(table, key)
      return record ? record.body : null
    },

    async put(table: string, key: string, value: unknown): Promise<void> {
      assertSafeCollection(table)
      assertSafeId(key)
      // Arbitrary JSON values including arrays (e.g. fioly.db.put('trips', 'current', expensesArray)) are first-class!
      await transport.call('app.db.put', table, key, value)
    },

    async remove(table: string, key: string): Promise<void> {
      await db.delete(table, key)
    },

    async delete(table: string, key: string): Promise<void> {
      await db.delete(table, key)
    },

    async list<T = unknown>(table: string): Promise<Array<{ key: string; value: T }>> {
      assertSafeCollection(table)
      const results: Array<{ key: string; value: T }> = []
      let cursor: string | undefined
      let totalBytes = 2 // "[]"
      // Paginate safely across cursor pages so small legacy tables are NEVER silently truncated at a single page,
      // while enforcing the hard safety cap of 500 records / 2 MiB UTF-8.
      while (results.length < maxLegacyRecords) {
        const remaining = maxLegacyRecords - results.length
        const page = await db.list<T>(table, {
          limit: Math.min(pageSize, remaining),
          ...(cursor !== undefined ? { cursor } : {}),
        })
        for (const record of page.items) {
          const entry = { key: record.id, value: record.body }
          const entryBytes = utf8Bytes(JSON.stringify(entry)) + (results.length > 0 ? 1 : 0)
          if (totalBytes + entryBytes > maxLegacyBytes) {
            return results
          }
          totalBytes += entryBytes
          results.push(entry)
          if (results.length >= maxLegacyRecords) {
            return results
          }
        }
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
      return results
    },
  })

  const fiolyFiles = Object.freeze({
    list: () => files.list(),
    read: (path: string) => files.read(path),
    write: (path: string, content: string) => files.write(path, content),
    remove: (path: string) => files.remove(path),
  })

  const fioly: FiolyClient = Object.freeze({
    theme: info.theme,
    preview: info.preview,
    state: fiolyState,
    db: fiolyDb,
    files: fiolyFiles,
    server: <T = unknown>(name: string, input?: unknown) => action.invoke<T>(name, input),
    plugin: <T = unknown>(name: string, input?: unknown) =>
      transport.call<T>('app.plugin.invoke', name, input === undefined ? null : input),
    app,
  })

  return { app, fioly }
}
