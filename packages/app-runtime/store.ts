import {
  applyRecordUpdate,
  computeContentDigest,
  isPlainObject,
  isSafeName,
  isSafeRelativeEntry,
  type AppManifest,
  type AppRecord,
  type AppSdkTransport,
  type DbBatchOp,
  type DbChangeEvent,
  type DbListOptions,
  type DbListResult,
  type DbUpdateOptions,
} from '../app-sdk/index.ts'
import { assertUtf8Limit, MAX_PAYLOAD_BYTES, utf8ByteLength } from './rate-limit.ts'

export const APP_DATA_DB_NAME = 'vb-app-data'
export const APP_DATA_DB_VERSION = 1
export const LEGACY_PROJECTS_DB_NAME = 'vb-light-projects'
export const LEGACY_PROJECTS_STORE_NAME = 'projects'
export const MAX_BINARY_FILE_BYTES = 8 * 1024 * 1024
export const MAX_BINARY_HANDLE_BYTES = 256 * 1024 * 1024

const DEFAULT_LIST_LIMIT = 100
const MAX_LIST_LIMIT = 500
const MAX_JSON_DEPTH = 32
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  parquet: 'application/vnd.apache.parquet',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  webm: 'audio/webm',
  m4a: 'audio/mp4',
}

export type AppFileMeta = {
  path: string
  mime: string
  sizeBytes: number
  digest: string
  updatedAt: number
  kind: 'text' | 'binary'
  handleId?: string
}

export type AppFileWriteOptions = {
  mime?: string
  digest?: string
  kind?: 'text' | 'binary'
}

export type AppBinaryFileHandleInput = {
  mime: string
  sizeBytes: number
  digest: string
  handleId?: string
  maxBytes?: number
}

export function isSha256Hex(digest: string): boolean {
  return typeof digest === 'string' && SHA256_HEX_RE.test(digest)
}

export function inferFileMime(path: string, fallback = 'text/plain; charset=utf-8'): string {
  const dot = path.lastIndexOf('.')
  if (dot <= 0 || dot === path.length - 1) return fallback
  const ext = path.slice(dot + 1).toLowerCase()
  return MIME_BY_EXTENSION[ext] ?? fallback
}

export function validateFileMime(mime: string): string {
  if (typeof mime !== 'string') {
    throw new AppStoreError('INVALID_DATA', 'File MIME type must be a string.')
  }
  const trimmed = mime.trim()
  if (!trimmed || trimmed.length > 255 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new AppStoreError('INVALID_DATA', `Invalid file MIME type "${mime}".`)
  }
  return trimmed
}

export type OwnershipClass = 'account' | 'device' | 'nobody'

export type PartitionStatus = 'active' | 'stashed' | 'wiped'

export type PartitionMeta = {
  partitionId: string
  ownership: OwnershipClass
  accountId?: string
  server?: string
  instance?: string
  status: PartitionStatus
  stashedAt?: number
  updatedAt: number
}

export type OutboxEntry = {
  id: string
  partitionId: string
  installationId: string
  appId: string
  spaceId?: string
  op: string
  collection?: string
  recordId?: string
  payload: unknown
  createdAt: number
  attempts: number
  status: 'pending' | 'inflight' | 'acked' | 'failed'
  lastError?: string
}

export type ChangeEntry = DbChangeEvent & {
  partitionId: string
  installationId: string
}

export type ReleaseEntry = {
  releaseId: string
  appId: string
  version: number
  sdkVersion: number
  reactRuntimeVersion?: string
  contentDigest: string
  compiledHtml: string
  manifest: AppManifest
  createdAt: number
}

export type InstallationEntry = {
  installationId: string
  appId: string
  releaseId: string
  spaceId?: string
  draftId?: string
  scope: string
  partitionId: string
  ownership: OwnershipClass
  installedAt: number
  updatedAt: number
  state: 'installed' | 'disabled' | 'uninstalled'
}

export type AppStoreErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'NON_OBJECT_PATCH'
  | 'INVALID_DATA'
  | 'PAYLOAD_TOO_LARGE'
  | 'PARTITION_LOCKED'
  | 'PARTITION_WIPED'
  | 'STORAGE_UNAVAILABLE'

export class AppStoreError extends Error {
  readonly code: AppStoreErrorCode

  constructor(code: AppStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AppStoreError'
    this.code = code
  }
}

export interface AppDataStore {
  get<T = unknown>(partitionId: string, installationId: string, collection: string, id: string): Promise<AppRecord<T> | null>
  list<T = unknown>(partitionId: string, installationId: string, collection: string, options?: DbListOptions): Promise<DbListResult<T>>
  insert<T = unknown>(partitionId: string, installationId: string, collection: string, id: string, body: T): Promise<AppRecord<T>>
  put<T = unknown>(partitionId: string, installationId: string, collection: string, id: string, body: T): Promise<AppRecord<T>>
  update<T = unknown>(
    partitionId: string,
    installationId: string,
    collection: string,
    id: string,
    patch: unknown,
    options?: DbUpdateOptions,
  ): Promise<AppRecord<T>>
  delete(partitionId: string, installationId: string, collection: string, id: string): Promise<boolean>
  batch(partitionId: string, installationId: string, ops: DbBatchOp[]): Promise<Array<AppRecord | boolean>>

  readonly files: {
    list(partitionId: string, installationId: string, prefix?: string): Promise<string[]>
    read(partitionId: string, installationId: string, path: string): Promise<string | null>
    write(
      partitionId: string,
      installationId: string,
      path: string,
      content: string,
      options?: AppFileWriteOptions,
    ): Promise<void>
    remove(partitionId: string, installationId: string, path: string): Promise<void>
    stat(partitionId: string, installationId: string, path: string): Promise<AppFileMeta | null>
    listMeta(partitionId: string, installationId: string, prefix?: string): Promise<AppFileMeta[]>
    writeBinary(
      partitionId: string,
      installationId: string,
      path: string,
      bytes: Uint8Array,
      options?: { mime?: string; maxBytes?: number; handleId?: string },
    ): Promise<AppFileMeta>
    readBinary(
      partitionId: string,
      installationId: string,
      path: string,
    ): Promise<{ bytes: Uint8Array; meta: AppFileMeta } | null>
    registerHandleMeta(
      partitionId: string,
      installationId: string,
      path: string,
      input: AppBinaryFileHandleInput,
    ): Promise<AppFileMeta>
  }

  readonly outbox: {
    enqueue(entry: Omit<OutboxEntry, 'id' | 'createdAt' | 'attempts' | 'status'> & { id?: string }): Promise<OutboxEntry>
    list(partitionId: string, installationId?: string): Promise<OutboxEntry[]>
    ack(partitionId: string, id: string): Promise<void>
    fail(partitionId: string, id: string, error: string): Promise<void>
    clear(partitionId: string, installationId?: string): Promise<void>
  }

  readonly changes: {
    list(partitionId: string, installationId: string, afterSeq?: number, limit?: number): Promise<ChangeEntry[]>
    subscribe(partitionId: string, installationId: string, collection: string, listener: (event: DbChangeEvent) => void): () => void
  }

  readonly releases: {
    put(release: ReleaseEntry): Promise<ReleaseEntry>
    get(releaseId: string): Promise<ReleaseEntry | null>
    listByApp(appId: string): Promise<ReleaseEntry[]>
    delete(releaseId: string): Promise<boolean>
  }

  readonly installations: {
    put(entry: InstallationEntry): Promise<InstallationEntry>
    get(partitionId: string, installationId: string): Promise<InstallationEntry | null>
    list(partitionId?: string): Promise<InstallationEntry[]>
    delete(partitionId: string, installationId: string): Promise<boolean>
  }

  readonly partitions: {
    register(meta: Omit<PartitionMeta, 'status' | 'updatedAt'> & { status?: PartitionStatus }): Promise<PartitionMeta>
    get(partitionId: string): Promise<PartitionMeta | null>
    list(): Promise<PartitionMeta[]>
    stash(partitionId: string): Promise<void>
    restore(partitionId: string): Promise<void>
    wipe(partitionId: string): Promise<void>
  }

  readonly meta: {
    get<T = unknown>(key: string): Promise<T | undefined>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
  }
}

export function accountPartitionId(server: string, instance: string, accountId: string): string {
  return 'account:' + JSON.stringify([server, instance, accountId])
}

export function personalPartitionId(deviceId = 'local'): string {
  return 'device:personal:' + deviceId
}

export function ephemeralPartitionId(tag = 'default'): string {
  return 'nobody:' + tag
}

function generateId(prefix = 'rec'): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return `${prefix}_${globalThis.crypto.randomUUID()}`
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Validates arbitrary JSON values (objects, arrays, strings, numbers, booleans, null)
 * while rejecting prototype pollution keys, getters, non-finite numbers, cycles, and oversized payloads.
 */
export function validateJsonValue(value: unknown, maxBytes: number = MAX_PAYLOAD_BYTES): string {
  let remaining = maxBytes
  const seen = new Set<object>()

  function visit(item: unknown, depth: number): void {
    if (depth > MAX_JSON_DEPTH) {
      throw new AppStoreError('INVALID_DATA', 'JSON nesting depth exceeded.')
    }
    remaining -= typeof item === 'string' ? item.length + 2 : 1
    if (remaining < 0) {
      throw new AppStoreError('PAYLOAD_TOO_LARGE', `Value exceeds ${maxBytes} byte limit.`)
    }
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new AppStoreError('INVALID_DATA', 'Non-finite numbers are not valid JSON.')
      return
    }
    if (typeof item !== 'object') {
      throw new AppStoreError('INVALID_DATA', 'Record body must be valid JSON.')
    }
    if (seen.has(item)) {
      throw new AppStoreError('INVALID_DATA', 'Circular structures are not valid JSON.')
    }
    seen.add(item)
    try {
      if (Array.isArray(item)) {
        if (Object.getPrototypeOf(item) !== Array.prototype) {
          throw new AppStoreError('INVALID_DATA', 'Custom array subclasses are not allowed.')
        }
        const keys = Reflect.ownKeys(item)
        if (keys.length !== item.length + 1) {
          throw new AppStoreError('INVALID_DATA', 'Sparse or extra-keyed arrays are not allowed.')
        }
        for (let i = 0; i < item.length; i++) {
          const desc = Object.getOwnPropertyDescriptor(item, i)
          if (!desc || !desc.enumerable || !('value' in desc)) {
            throw new AppStoreError('INVALID_DATA', 'Array getters or holes are not allowed.')
          }
          visit(desc.value, depth + 1)
        }
        return
      }
      if (!isPlainObject(item)) {
        throw new AppStoreError('INVALID_DATA', 'Only plain objects and arrays are valid JSON containers.')
      }
      for (const key of Reflect.ownKeys(item)) {
        if (typeof key !== 'string' || !isSafeName(key)) {
          throw new AppStoreError('INVALID_DATA', `Forbidden property key: ${String(key)}`)
        }
        const desc = Object.getOwnPropertyDescriptor(item, key)
        if (!desc || !desc.enumerable || !('value' in desc)) {
          throw new AppStoreError('INVALID_DATA', `Accessor properties are not allowed: ${key}`)
        }
        remaining -= key.length + 3
        visit(desc.value, depth + 1)
      }
    } finally {
      seen.delete(item)
    }
  }

  visit(value, 0)
  const serialized = JSON.stringify(value)
  try {
    assertUtf8Limit(serialized, maxBytes, `Value exceeds ${maxBytes} UTF-8 byte limit.`)
  } catch (error) {
    throw new AppStoreError('PAYLOAD_TOO_LARGE', error instanceof Error ? error.message : 'Payload too large.')
  }
  return serialized
}

type StoredRecord = AppRecord & { partitionId: string; installationId: string }
type StoredFile = {
  partitionId: string
  installationId: string
  path: string
  content?: string
  bytes?: Uint8Array
  mime?: string
  sizeBytes?: number
  digest?: string
  kind?: 'text' | 'binary'
  handleId?: string
  updatedAt: number
}
type StoredFileMeta = {
  partitionId: string
  installationId: string
  path: string
  mime: string
  sizeBytes: number
  digest: string
  kind: 'text' | 'binary'
  handleId?: string
  updatedAt: number
}

type KeyRange = {
  lower: string
  upper: string
  upperOpen?: boolean
}

type StoreKey =
  | 'records'
  | 'files'
  | 'outbox'
  | 'changes'
  | 'releases'
  | 'installations'
  | 'partitions'
  | 'meta'

const ALL_STORES: readonly StoreKey[] = [
  'records',
  'files',
  'outbox',
  'changes',
  'releases',
  'installations',
  'partitions',
  'meta',
]

interface KvBackend {
  get<T>(store: StoreKey, key: string): Promise<T | undefined>
  getManyByKeys<T>(store: StoreKey, keys: string[]): Promise<Array<[string, T]>>
  getAll<T>(store: StoreKey): Promise<Array<[string, T]>>
  listKeys(store: StoreKey, range?: KeyRange): Promise<string[]>
  put(store: StoreKey, key: string, value: unknown): Promise<void>
  delete(store: StoreKey, key: string): Promise<void>
  deleteMany(ops: Array<{ store: StoreKey; key: string }>): Promise<void>
  putMany(ops: Array<{ store: StoreKey; key: string; value?: unknown; del?: boolean }>): Promise<void>
}

function keyInRange(key: string, range?: KeyRange): boolean {
  if (!range) return true
  if (key < range.lower) return false
  return range.upperOpen === false ? key <= range.upper : key < range.upper
}

class MemoryKvBackend implements KvBackend {
  private readonly tables = new Map<StoreKey, Map<string, unknown>>(
    ALL_STORES.map(name => [name, new Map<string, unknown>()]),
  )

  async get<T>(store: StoreKey, key: string): Promise<T | undefined> {
    const val = this.tables.get(store)!.get(key)
    return val === undefined ? undefined : structuredClone(val as T)
  }

  async getManyByKeys<T>(store: StoreKey, keys: string[]): Promise<Array<[string, T]>> {
    const table = this.tables.get(store)!
    const out: Array<[string, T]> = []
    for (const key of keys) {
      const val = table.get(key)
      if (val !== undefined) out.push([key, structuredClone(val as T)])
    }
    return out
  }

  async getAll<T>(store: StoreKey): Promise<Array<[string, T]>> {
    const out: Array<[string, T]> = []
    for (const [k, v] of this.tables.get(store)!.entries()) {
      out.push([k, structuredClone(v as T)])
    }
    return out
  }

  async listKeys(store: StoreKey, range?: KeyRange): Promise<string[]> {
    const out: string[] = []
    for (const key of this.tables.get(store)!.keys()) {
      if (keyInRange(key, range)) out.push(key)
    }
    return out
  }

  async put(store: StoreKey, key: string, value: unknown): Promise<void> {
    this.tables.get(store)!.set(key, structuredClone(value))
  }

  async delete(store: StoreKey, key: string): Promise<void> {
    this.tables.get(store)!.delete(key)
  }

  async deleteMany(ops: Array<{ store: StoreKey; key: string }>): Promise<void> {
    for (const op of ops) this.tables.get(op.store)!.delete(op.key)
  }

  async putMany(ops: Array<{ store: StoreKey; key: string; value?: unknown; del?: boolean }>): Promise<void> {
    // Atomic in-memory staging
    const staged = ops.map(op => ({ ...op, cloned: op.del ? undefined : structuredClone(op.value) }))
    for (const op of staged) {
      const table = this.tables.get(op.store)!
      if (op.del) table.delete(op.key)
      else table.set(op.key, op.cloned)
    }
  }
}

class IndexedDbKvBackend implements KvBackend {
  constructor(private readonly dbName: string = APP_DATA_DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      if (!globalThis.indexedDB) {
        reject(new AppStoreError('STORAGE_UNAVAILABLE', 'IndexedDB is unavailable.'))
        return
      }
      const req = globalThis.indexedDB.open(this.dbName, APP_DATA_DB_VERSION)
      let blocked = false
      req.onupgradeneeded = () => {
        const db = req.result
        for (const name of ALL_STORES) {
          if (!db.objectStoreNames?.contains?.(name)) {
            db.createObjectStore(name)
          }
        }
      }
      req.onerror = () => reject(new AppStoreError('STORAGE_UNAVAILABLE', 'Failed to open vb-app-data IndexedDB.', { cause: req.error }))
      req.onblocked = () => {
        blocked = true
        reject(new AppStoreError('STORAGE_UNAVAILABLE', 'vb-app-data IndexedDB open blocked.'))
      }
      req.onsuccess = () => {
        if (blocked) req.result.close()
        else resolve(req.result)
      }
    })
  }

  private async runTx<T>(
    stores: StoreKey[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T> {
    const db = await this.open()
    try {
      let tx!: IDBTransaction
      let outcome!: Promise<T> | T
      const txDone = new Promise<void>((resolve, reject) => {
        tx = db.transaction(stores, mode)
        tx.onabort = () => reject(new AppStoreError('STORAGE_UNAVAILABLE', 'IndexedDB transaction aborted.', { cause: tx.error }))
        tx.onerror = () => reject(new AppStoreError('STORAGE_UNAVAILABLE', 'IndexedDB transaction error.', { cause: tx.error }))
        tx.oncomplete = () => resolve()
        try {
          outcome = fn(tx)
        } catch (error) {
          try {
            tx.abort()
          } catch {
            // ignore abort error
          }
          reject(error)
        }
      })
      const valuePromise = Promise.resolve(outcome).catch(error => {
        try {
          tx.abort()
        } catch {
          // ignore abort error
        }
        throw error
      })
      const [value] = await Promise.all([valuePromise, txDone])
      return value
    } finally {
      db.close()
    }
  }

  private reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }

  async get<T>(store: StoreKey, key: string): Promise<T | undefined> {
    return this.runTx([store], 'readonly', async tx => {
      const val = await this.reqToPromise(tx.objectStore(store).get(key))
      return val === undefined ? undefined : (structuredClone(val) as T)
    })
  }

  async getManyByKeys<T>(store: StoreKey, keys: string[]): Promise<Array<[string, T]>> {
    if (keys.length === 0) return []
    return this.runTx([store], 'readonly', async tx => {
      const objStore = tx.objectStore(store)
      const values = await Promise.all(keys.map(k => this.reqToPromise(objStore.get(k))))
      const out: Array<[string, T]> = []
      for (let i = 0; i < keys.length; i++) {
        if (values[i] !== undefined) out.push([keys[i], structuredClone(values[i]) as T])
      }
      return out
    })
  }

  async getAll<T>(store: StoreKey): Promise<Array<[string, T]>> {
    return this.runTx([store], 'readonly', async tx => {
      const objStore = tx.objectStore(store)
      const [keys, values] = await Promise.all([
        this.reqToPromise(objStore.getAllKeys()),
        this.reqToPromise(objStore.getAll()),
      ])
      const out: Array<[string, T]> = []
      for (let i = 0; i < keys.length; i++) {
        out.push([String(keys[i]), structuredClone(values[i]) as T])
      }
      return out
    })
  }

  async listKeys(store: StoreKey, range?: KeyRange): Promise<string[]> {
    return this.runTx([store], 'readonly', async tx => {
      const objStore = tx.objectStore(store)
      const idbRange =
        range && typeof globalThis.IDBKeyRange?.bound === 'function'
          ? globalThis.IDBKeyRange.bound(range.lower, range.upper, false, range.upperOpen ?? true)
          : undefined

      if (typeof objStore.openKeyCursor === 'function') {
        return new Promise<string[]>((resolve, reject) => {
          const out: string[] = []
          const req = idbRange ? objStore.openKeyCursor(idbRange) : objStore.openKeyCursor()
          req.onsuccess = () => {
            const cursor = req.result
            if (!cursor) {
              resolve(out)
              return
            }
            const k = String(cursor.key)
            if (keyInRange(k, range)) out.push(k)
            cursor.continue()
          }
          req.onerror = () => reject(req.error)
        })
      }

      const rawKeys = await this.reqToPromise(idbRange ? objStore.getAllKeys(idbRange) : objStore.getAllKeys())
      const out: string[] = []
      for (const rawKey of rawKeys) {
        const k = String(rawKey)
        if (keyInRange(k, range)) out.push(k)
      }
      return out
    })
  }

  async put(store: StoreKey, key: string, value: unknown): Promise<void> {
    await this.runTx([store], 'readwrite', tx => {
      tx.objectStore(store).put(structuredClone(value), key)
    })
  }

  async delete(store: StoreKey, key: string): Promise<void> {
    await this.runTx([store], 'readwrite', tx => {
      tx.objectStore(store).delete(key)
    })
  }

  async deleteMany(ops: Array<{ store: StoreKey; key: string }>): Promise<void> {
    if (ops.length === 0) return
    const stores = Array.from(new Set(ops.map(o => o.store)))
    await this.runTx(stores, 'readwrite', tx => {
      for (const op of ops) tx.objectStore(op.store).delete(op.key)
    })
  }

  async putMany(ops: Array<{ store: StoreKey; key: string; value?: unknown; del?: boolean }>): Promise<void> {
    if (ops.length === 0) return
    const stores = Array.from(new Set(ops.map(o => o.store)))
    await this.runTx(stores, 'readwrite', tx => {
      for (const op of ops) {
        const s = tx.objectStore(op.store)
        if (op.del) s.delete(op.key)
        else s.put(structuredClone(op.value), op.key)
      }
    })
  }
}

function recordKey(partitionId: string, installationId: string, collection: string, id: string): string {
  return JSON.stringify([partitionId, installationId, collection, id])
}

const FILE_META_PREFIX = 'filemeta:'

function fileKey(partitionId: string, installationId: string, path: string): string {
  return JSON.stringify([partitionId, installationId, path])
}

function fileMetaKey(partitionId: string, installationId: string, path: string): string {
  return FILE_META_PREFIX + fileKey(partitionId, installationId, path)
}

function fileKeyRange(partitionId: string, installationId: string): KeyRange {
  const prefix = JSON.stringify([partitionId, installationId]).slice(0, -1) + ','
  // JSON stringified path always begins with '"' (0x22); '#' (0x23) is the tight exclusive upper bound.
  return { lower: prefix + '"', upper: prefix + '#', upperOpen: true }
}

function partitionFileKeyRange(partitionId: string): KeyRange {
  const prefix = '[' + JSON.stringify(partitionId) + ','
  return { lower: prefix + '"', upper: prefix + '#', upperOpen: true }
}

function partitionFileMetaPrefix(partitionId: string): string {
  return FILE_META_PREFIX + '[' + JSON.stringify(partitionId) + ','
}

function parseFileKey(rawKey: string): [string, string, string] | null {
  try {
    const parsed = JSON.parse(rawKey)
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      typeof parsed[2] === 'string'
    ) {
      return [parsed[0], parsed[1], parsed[2]]
    }
  } catch {
    // Ignore malformed key
  }
  return null
}

function toPublicFileMeta(meta: StoredFileMeta): AppFileMeta {
  return {
    path: meta.path,
    mime: meta.mime,
    sizeBytes: meta.sizeBytes,
    digest: meta.digest,
    updatedAt: meta.updatedAt,
    kind: meta.kind,
    ...(meta.handleId !== undefined ? { handleId: meta.handleId } : {}),
  }
}

async function computeFileMetaFromLegacy(stored: StoredFile): Promise<AppFileMeta> {
  const kind: 'text' | 'binary' = stored.kind ?? (stored.bytes !== undefined && stored.content === undefined ? 'binary' : 'text')
  let sizeBytes = stored.sizeBytes
  let digest = stored.digest
  if (sizeBytes === undefined) {
    if (stored.bytes instanceof Uint8Array) sizeBytes = stored.bytes.byteLength
    else if (typeof stored.content === 'string') sizeBytes = utf8ByteLength(stored.content)
    else sizeBytes = 0
  }
  if (!digest || !isSha256Hex(digest)) {
    if (stored.bytes instanceof Uint8Array) digest = await computeContentDigest(stored.bytes)
    else if (typeof stored.content === 'string') digest = await computeContentDigest(stored.content)
    else digest = await computeContentDigest('')
  }
  const mime = stored.mime ?? inferFileMime(stored.path, kind === 'binary' ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  return {
    path: stored.path,
    mime,
    sizeBytes,
    digest,
    updatedAt: stored.updatedAt,
    kind,
    ...(stored.handleId !== undefined ? { handleId: stored.handleId } : {}),
  }
}

function installKey(partitionId: string, installationId: string): string {
  return JSON.stringify([partitionId, installationId])
}

function outboxKey(partitionId: string, id: string): string {
  return JSON.stringify([partitionId, id])
}

function changeKey(partitionId: string, installationId: string, seq: number): string {
  return JSON.stringify([partitionId, installationId, String(seq).padStart(12, '0')])
}

function toPublicRecord<T>(stored: StoredRecord): AppRecord<T> {
  return {
    id: stored.id,
    collection: stored.collection,
    body: stored.body as T,
    version: stored.version,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  }
}

/**
 * Web `vb-app-data` IndexedDB (with automatic in-memory fallback when IndexedDB is absent)
 * implementing the unified AppDataStore contract.
 */
export class WebAppDataStore implements AppDataStore {
  private readonly backend: KvBackend
  private readonly changeListeners = new Map<string, Set<(event: DbChangeEvent) => void>>()
  private changeSeq = 0

  constructor(options: { dbName?: string; backend?: 'indexeddb' | 'memory' } = {}) {
    const useIdb = options.backend === 'indexeddb' || (options.backend !== 'memory' && Boolean(globalThis.indexedDB))
    this.backend = useIdb ? new IndexedDbKvBackend(options.dbName ?? APP_DATA_DB_NAME) : new MemoryKvBackend()
  }

  private async assertPartitionActive(partitionId: string): Promise<void> {
    if (!partitionId || !partitionId.trim()) {
      throw new AppStoreError('INVALID_DATA', 'partitionId is required.')
    }
    const meta = await this.backend.get<PartitionMeta>('partitions', partitionId)
    if (!meta) return // Unregistered ad-hoc partition defaults to active until registered.
    if (meta.status === 'stashed') {
      throw new AppStoreError('PARTITION_LOCKED', `Partition "${partitionId}" is stashed until re-authentication.`)
    }
    if (meta.status === 'wiped') {
      throw new AppStoreError('PARTITION_WIPED', `Partition "${partitionId}" has been permanently wiped.`)
    }
  }

  private notifyChange(entry: ChangeEntry): void {
    const exactKey = JSON.stringify([entry.partitionId, entry.installationId, entry.collection])
    const wildKey = JSON.stringify([entry.partitionId, entry.installationId, '*'])
    const publicEvent: DbChangeEvent = {
      seq: entry.seq,
      collection: entry.collection,
      recordId: entry.recordId,
      kind: entry.kind,
      version: entry.version,
      timestamp: entry.timestamp,
      ...(entry.body !== undefined ? { body: structuredClone(entry.body) } : {}),
    }
    for (const key of [exactKey, wildKey]) {
      const listeners = this.changeListeners.get(key)
      if (!listeners) continue
      for (const listener of listeners) {
        try {
          listener(publicEvent)
        } catch {
          // Listener failure cannot break storage commit.
        }
      }
    }
  }

  private nextChange(
    partitionId: string,
    installationId: string,
    collection: string,
    recordId: string,
    kind: ChangeEntry['kind'],
    version: number,
    body?: unknown,
  ): ChangeEntry {
    return {
      seq: ++this.changeSeq,
      partitionId,
      installationId,
      collection,
      recordId,
      kind,
      version,
      timestamp: Date.now(),
      ...(body !== undefined ? { body } : {}),
    }
  }

  async get<T = unknown>(partitionId: string, installationId: string, collection: string, id: string): Promise<AppRecord<T> | null> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection) || !isSafeName(id)) throw new AppStoreError('INVALID_DATA', 'Invalid collection or record id.')
    const stored = await this.backend.get<StoredRecord>('records', recordKey(partitionId, installationId, collection, id))
    return stored ? toPublicRecord<T>(stored) : null
  }

  async list<T = unknown>(
    partitionId: string,
    installationId: string,
    collection: string,
    options: DbListOptions = {},
  ): Promise<DbListResult<T>> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection)) throw new AppStoreError('INVALID_DATA', 'Invalid collection name.')
    const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT))
    const all = await this.backend.getAll<StoredRecord>('records')
    const matched = all
      .map(([, rec]) => rec)
      .filter(
        rec =>
          rec.partitionId === partitionId &&
          rec.installationId === installationId &&
          rec.collection === collection &&
          (!options.prefix || rec.id.startsWith(options.prefix)),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    let startIndex = 0
    if (options.cursor !== undefined) {
      startIndex = matched.findIndex(rec => rec.id > options.cursor!)
      if (startIndex === -1) return { items: [], nextCursor: null, truncated: false }
    }

    const items: AppRecord<T>[] = []
    let totalBytes = 2
    let idx = startIndex
    let hitByteCap = false
    while (idx < matched.length && items.length < limit) {
      const pub = toPublicRecord<T>(matched[idx])
      const bytes = utf8ByteLength(JSON.stringify(pub)) + (items.length > 0 ? 1 : 0)
      if (totalBytes + bytes > MAX_PAYLOAD_BYTES) {
        hitByteCap = true
        break
      }
      totalBytes += bytes
      items.push(pub)
      idx++
    }
    const hasMore = idx < matched.length
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null
    return { items, nextCursor, truncated: hasMore || hitByteCap }
  }

  async insert<T = unknown>(partitionId: string, installationId: string, collection: string, id: string, body: T): Promise<AppRecord<T>> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection) || !isSafeName(id)) throw new AppStoreError('INVALID_DATA', 'Invalid collection or record id.')
    const parsedBody = JSON.parse(validateJsonValue(body)) as T
    const key = recordKey(partitionId, installationId, collection, id)
    const existing = await this.backend.get<StoredRecord>('records', key)
    if (existing) {
      throw new AppStoreError('ALREADY_EXISTS', `Record "${collection}/${id}" already exists.`)
    }
    const now = Date.now()
    const stored: StoredRecord = {
      partitionId,
      installationId,
      id,
      collection,
      body: parsedBody,
      version: 1,
      createdAt: now,
      updatedAt: now,
    }
    const change = this.nextChange(partitionId, installationId, collection, id, 'insert', 1, parsedBody)
    await this.backend.putMany([
      { store: 'records', key, value: stored },
      { store: 'changes', key: changeKey(partitionId, installationId, change.seq), value: change },
    ])
    this.notifyChange(change)
    return toPublicRecord<T>(stored)
  }

  async put<T = unknown>(partitionId: string, installationId: string, collection: string, id: string, body: T): Promise<AppRecord<T>> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection) || !isSafeName(id)) throw new AppStoreError('INVALID_DATA', 'Invalid collection or record id.')
    const parsedBody = JSON.parse(validateJsonValue(body)) as T
    const key = recordKey(partitionId, installationId, collection, id)
    const existing = await this.backend.get<StoredRecord>('records', key)
    const now = Date.now()
    const stored: StoredRecord = {
      partitionId,
      installationId,
      id,
      collection,
      body: parsedBody,
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    const change = this.nextChange(
      partitionId,
      installationId,
      collection,
      id,
      existing ? 'update' : 'insert',
      stored.version,
      parsedBody,
    )
    await this.backend.putMany([
      { store: 'records', key, value: stored },
      { store: 'changes', key: changeKey(partitionId, installationId, change.seq), value: change },
    ])
    this.notifyChange(change)
    return toPublicRecord<T>(stored)
  }

  async update<T = unknown>(
    partitionId: string,
    installationId: string,
    collection: string,
    id: string,
    patch: unknown,
    options?: DbUpdateOptions,
  ): Promise<AppRecord<T>> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection) || !isSafeName(id)) throw new AppStoreError('INVALID_DATA', 'Invalid collection or record id.')
    const parsedPatch = JSON.parse(validateJsonValue(patch))
    const key = recordKey(partitionId, installationId, collection, id)
    const existing = await this.backend.get<StoredRecord>('records', key)
    if (!existing) {
      throw new AppStoreError('NOT_FOUND', `Record "${collection}/${id}" not found.`)
    }
    if (options?.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new AppStoreError('CONFLICT', `Expected version ${options.expectedVersion}, got ${existing.version}.`)
    }
    let nextBody: unknown
    try {
      nextBody = applyRecordUpdate(existing.body, parsedPatch, options)
    } catch (error) {
      throw new AppStoreError('NON_OBJECT_PATCH', error instanceof Error ? error.message : 'Invalid partial patch.')
    }
    const validatedBody = JSON.parse(validateJsonValue(nextBody)) as T
    const stored: StoredRecord = {
      ...existing,
      body: validatedBody,
      version: existing.version + 1,
      updatedAt: Date.now(),
    }
    const change = this.nextChange(partitionId, installationId, collection, id, 'update', stored.version, validatedBody)
    await this.backend.putMany([
      { store: 'records', key, value: stored },
      { store: 'changes', key: changeKey(partitionId, installationId, change.seq), value: change },
    ])
    this.notifyChange(change)
    return toPublicRecord<T>(stored)
  }

  async delete(partitionId: string, installationId: string, collection: string, id: string): Promise<boolean> {
    await this.assertPartitionActive(partitionId)
    if (!isSafeName(collection) || !isSafeName(id)) throw new AppStoreError('INVALID_DATA', 'Invalid collection or record id.')
    const key = recordKey(partitionId, installationId, collection, id)
    const existing = await this.backend.get<StoredRecord>('records', key)
    if (!existing) return false
    const change = this.nextChange(partitionId, installationId, collection, id, 'delete', existing.version + 1)
    await this.backend.putMany([
      { store: 'records', key, del: true },
      { store: 'changes', key: changeKey(partitionId, installationId, change.seq), value: change },
    ])
    this.notifyChange(change)
    return true
  }

  async batch(partitionId: string, installationId: string, ops: DbBatchOp[]): Promise<Array<AppRecord | boolean>> {
    await this.assertPartitionActive(partitionId)
    if (!Array.isArray(ops)) throw new AppStoreError('INVALID_DATA', 'Batch ops must be an array.')
    if (ops.length > 200) throw new AppStoreError('INVALID_DATA', 'Batch exceeds 200 operations.')

    // Stage all reads & validations atomically before committing any write.
    const stagedRecords = new Map<string, StoredRecord | null>()
    const mutations: Array<{ store: StoreKey; key: string; value?: unknown; del?: boolean }> = []
    const pendingChanges: ChangeEntry[] = []
    const results: Array<AppRecord | boolean> = []

    const loadCurrent = async (collection: string, id: string): Promise<StoredRecord | null> => {
      const k = recordKey(partitionId, installationId, collection, id)
      if (stagedRecords.has(k)) return stagedRecords.get(k)!
      const rec = (await this.backend.get<StoredRecord>('records', k)) ?? null
      stagedRecords.set(k, rec)
      return rec
    }

    for (const op of ops) {
      if (!isSafeName(op.collection)) throw new AppStoreError('INVALID_DATA', `Invalid collection "${op.collection}".`)
      if (op.op === 'insert') {
        const id = op.id ?? generateId('rec')
        if (!isSafeName(id)) throw new AppStoreError('INVALID_DATA', `Invalid record id "${id}".`)
        const parsedBody = JSON.parse(validateJsonValue(op.body))
        const existing = await loadCurrent(op.collection, id)
        if (existing) throw new AppStoreError('ALREADY_EXISTS', `Record "${op.collection}/${id}" already exists.`)
        const now = Date.now()
        const next: StoredRecord = {
          partitionId,
          installationId,
          id,
          collection: op.collection,
          body: parsedBody,
          version: 1,
          createdAt: now,
          updatedAt: now,
        }
        const k = recordKey(partitionId, installationId, op.collection, id)
        stagedRecords.set(k, next)
        const ch = this.nextChange(partitionId, installationId, op.collection, id, 'insert', 1, parsedBody)
        mutations.push({ store: 'records', key: k, value: next })
        mutations.push({ store: 'changes', key: changeKey(partitionId, installationId, ch.seq), value: ch })
        pendingChanges.push(ch)
        results.push(toPublicRecord(next))
      } else if (op.op === 'put') {
        if (!isSafeName(op.id)) throw new AppStoreError('INVALID_DATA', `Invalid record id "${op.id}".`)
        const parsedBody = JSON.parse(validateJsonValue(op.body))
        const existing = await loadCurrent(op.collection, op.id)
        const now = Date.now()
        const next: StoredRecord = {
          partitionId,
          installationId,
          id: op.id,
          collection: op.collection,
          body: parsedBody,
          version: (existing?.version ?? 0) + 1,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        }
        const k = recordKey(partitionId, installationId, op.collection, op.id)
        stagedRecords.set(k, next)
        const ch = this.nextChange(partitionId, installationId, op.collection, op.id, existing ? 'update' : 'insert', next.version, parsedBody)
        mutations.push({ store: 'records', key: k, value: next })
        mutations.push({ store: 'changes', key: changeKey(partitionId, installationId, ch.seq), value: ch })
        pendingChanges.push(ch)
        results.push(toPublicRecord(next))
      } else if (op.op === 'update') {
        if (!isSafeName(op.id)) throw new AppStoreError('INVALID_DATA', `Invalid record id "${op.id}".`)
        const parsedPatch = JSON.parse(validateJsonValue(op.patch))
        const existing = await loadCurrent(op.collection, op.id)
        if (!existing) throw new AppStoreError('NOT_FOUND', `Record "${op.collection}/${op.id}" not found.`)
        if (op.expectedVersion !== undefined && existing.version !== op.expectedVersion) {
          throw new AppStoreError('CONFLICT', `Expected version ${op.expectedVersion}, got ${existing.version}.`)
        }
        let nextBody: unknown
        try {
          nextBody = applyRecordUpdate(existing.body, parsedPatch, { replace: op.replace, expectedVersion: op.expectedVersion })
        } catch (error) {
          throw new AppStoreError('NON_OBJECT_PATCH', error instanceof Error ? error.message : 'Invalid partial patch.')
        }
        const validated = JSON.parse(validateJsonValue(nextBody))
        const next: StoredRecord = { ...existing, body: validated, version: existing.version + 1, updatedAt: Date.now() }
        const k = recordKey(partitionId, installationId, op.collection, op.id)
        stagedRecords.set(k, next)
        const ch = this.nextChange(partitionId, installationId, op.collection, op.id, 'update', next.version, validated)
        mutations.push({ store: 'records', key: k, value: next })
        mutations.push({ store: 'changes', key: changeKey(partitionId, installationId, ch.seq), value: ch })
        pendingChanges.push(ch)
        results.push(toPublicRecord(next))
      } else if (op.op === 'delete') {
        if (!isSafeName(op.id)) throw new AppStoreError('INVALID_DATA', `Invalid record id "${op.id}".`)
        const existing = await loadCurrent(op.collection, op.id)
        if (!existing) {
          results.push(false)
          continue
        }
        const k = recordKey(partitionId, installationId, op.collection, op.id)
        stagedRecords.set(k, null)
        const ch = this.nextChange(partitionId, installationId, op.collection, op.id, 'delete', existing.version + 1)
        mutations.push({ store: 'records', key: k, del: true })
        mutations.push({ store: 'changes', key: changeKey(partitionId, installationId, ch.seq), value: ch })
        pendingChanges.push(ch)
        results.push(true)
      } else {
        throw new AppStoreError('INVALID_DATA', 'Unsupported batch op.')
      }
    }

    await this.backend.putMany(mutations)
    for (const ch of pendingChanges) this.notifyChange(ch)
    return results
  }

  readonly files = {
    list: async (partitionId: string, installationId: string, prefix?: string): Promise<string[]> => {
      await this.assertPartitionActive(partitionId)
      if (prefix !== undefined && typeof prefix !== 'string') {
        throw new AppStoreError('INVALID_DATA', 'File prefix must be a string.')
      }
      // Key-only cursor/index scan: NEVER loads file bodies from IndexedDB or memory backend!
      const keys = await this.backend.listKeys('files', fileKeyRange(partitionId, installationId))
      const paths: string[] = []
      for (const rawKey of keys) {
        const parsed = parseFileKey(rawKey)
        if (!parsed) continue
        const [part, inst, filePath] = parsed
        if (part !== partitionId || inst !== installationId) continue
        if (prefix && !filePath.startsWith(prefix)) continue
        paths.push(filePath)
      }
      return paths.sort()
    },
    read: async (partitionId: string, installationId: string, path: string): Promise<string | null> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      const file = await this.backend.get<StoredFile>('files', fileKey(partitionId, installationId, path))
      return file && typeof file.content === 'string' ? file.content : null
    },
    write: async (
      partitionId: string,
      installationId: string,
      path: string,
      content: string,
      options?: AppFileWriteOptions,
    ): Promise<void> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      if (typeof content !== 'string') throw new AppStoreError('INVALID_DATA', 'File content must be a string.')
      try {
        assertUtf8Limit(content, MAX_PAYLOAD_BYTES, 'File content exceeds 2 MiB UTF-8 limit.')
      } catch (error) {
        throw new AppStoreError('PAYLOAD_TOO_LARGE', error instanceof Error ? error.message : 'File too large.')
      }
      const mime = options?.mime ? validateFileMime(options.mime) : inferFileMime(path, 'text/plain; charset=utf-8')
      const sizeBytes = utf8ByteLength(content)
      const digest = options?.digest !== undefined ? options.digest : await computeContentDigest(content)
      if (!isSha256Hex(digest)) {
        throw new AppStoreError('INVALID_DATA', 'File digest must be a 64-character lowercase SHA-256 hex string.')
      }
      const kind: 'text' | 'binary' = options?.kind ?? 'text'
      const updatedAt = Date.now()
      const entry: StoredFile = {
        partitionId,
        installationId,
        path,
        content,
        mime,
        sizeBytes,
        digest,
        kind,
        updatedAt,
      }
      const meta: StoredFileMeta = {
        partitionId,
        installationId,
        path,
        mime,
        sizeBytes,
        digest,
        kind,
        updatedAt,
      }
      await this.backend.putMany([
        { store: 'files', key: fileKey(partitionId, installationId, path), value: entry },
        { store: 'meta', key: fileMetaKey(partitionId, installationId, path), value: meta },
      ])
    },
    remove: async (partitionId: string, installationId: string, path: string): Promise<void> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      await this.backend.deleteMany([
        { store: 'files', key: fileKey(partitionId, installationId, path) },
        { store: 'meta', key: fileMetaKey(partitionId, installationId, path) },
      ])
    },
    stat: async (partitionId: string, installationId: string, path: string): Promise<AppFileMeta | null> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      const meta = await this.backend.get<StoredFileMeta>('meta', fileMetaKey(partitionId, installationId, path))
      if (meta) return toPublicFileMeta(meta)
      const legacy = await this.backend.get<StoredFile>('files', fileKey(partitionId, installationId, path))
      if (!legacy) return null
      return computeFileMetaFromLegacy(legacy)
    },
    listMeta: async (partitionId: string, installationId: string, prefix?: string): Promise<AppFileMeta[]> => {
      const paths = await this.files.list(partitionId, installationId, prefix)
      if (paths.length === 0) return []
      const metaKeys = paths.map(p => fileMetaKey(partitionId, installationId, p))
      const found = await this.backend.getManyByKeys<StoredFileMeta>('meta', metaKeys)
      const byPath = new Map<string, AppFileMeta>()
      for (const [, m] of found) byPath.set(m.path, toPublicFileMeta(m))
      const results: AppFileMeta[] = []
      for (const p of paths) {
        const cached = byPath.get(p)
        if (cached) {
          results.push(cached)
        } else {
          const fallback = await this.files.stat(partitionId, installationId, p)
          if (fallback) results.push(fallback)
        }
      }
      return results
    },
    writeBinary: async (
      partitionId: string,
      installationId: string,
      path: string,
      bytes: Uint8Array,
      options: { mime?: string; maxBytes?: number; handleId?: string } = {},
    ): Promise<AppFileMeta> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      if (!(bytes instanceof Uint8Array)) {
        throw new AppStoreError('INVALID_DATA', 'Binary file content must be a Uint8Array.')
      }
      const cap =
        options.maxBytes !== undefined
          ? Math.max(0, Math.min(options.maxBytes, MAX_BINARY_FILE_BYTES))
          : MAX_BINARY_FILE_BYTES
      if (bytes.byteLength > cap) {
        throw new AppStoreError('PAYLOAD_TOO_LARGE', `Binary file exceeds ${cap} byte limit.`)
      }
      const mime = options.mime ? validateFileMime(options.mime) : inferFileMime(path, 'application/octet-stream')
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const digest = await computeContentDigest(copy)
      const updatedAt = Date.now()
      const handleId = options.handleId !== undefined ? options.handleId : undefined
      if (handleId !== undefined && (typeof handleId !== 'string' || !handleId.trim() || handleId.length > 256)) {
        throw new AppStoreError('INVALID_DATA', 'Invalid binary file handleId.')
      }
      const entry: StoredFile = {
        partitionId,
        installationId,
        path,
        bytes: copy,
        mime,
        sizeBytes: copy.byteLength,
        digest,
        kind: 'binary',
        ...(handleId !== undefined ? { handleId } : {}),
        updatedAt,
      }
      const meta: StoredFileMeta = {
        partitionId,
        installationId,
        path,
        mime,
        sizeBytes: copy.byteLength,
        digest,
        kind: 'binary',
        ...(handleId !== undefined ? { handleId } : {}),
        updatedAt,
      }
      await this.backend.putMany([
        { store: 'files', key: fileKey(partitionId, installationId, path), value: entry },
        { store: 'meta', key: fileMetaKey(partitionId, installationId, path), value: meta },
      ])
      return toPublicFileMeta(meta)
    },
    readBinary: async (
      partitionId: string,
      installationId: string,
      path: string,
    ): Promise<{ bytes: Uint8Array; meta: AppFileMeta } | null> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      const stored = await this.backend.get<StoredFile>('files', fileKey(partitionId, installationId, path))
      if (!stored) return null
      if (stored.bytes instanceof Uint8Array) {
        const meta = await computeFileMetaFromLegacy(stored)
        return { bytes: new Uint8Array(stored.bytes), meta }
      }
      if (typeof stored.content === 'string') {
        const bytes = new TextEncoder().encode(stored.content)
        const meta = await computeFileMetaFromLegacy(stored)
        return { bytes, meta }
      }
      return null
    },
    registerHandleMeta: async (
      partitionId: string,
      installationId: string,
      path: string,
      input: AppBinaryFileHandleInput,
    ): Promise<AppFileMeta> => {
      await this.assertPartitionActive(partitionId)
      if (!isSafeRelativeEntry(path)) throw new AppStoreError('INVALID_DATA', `Invalid file path "${path}".`)
      const mime = validateFileMime(input.mime)
      const cap =
        input.maxBytes !== undefined
          ? Math.max(0, Math.min(input.maxBytes, MAX_BINARY_HANDLE_BYTES))
          : MAX_BINARY_HANDLE_BYTES
      if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
        throw new AppStoreError('INVALID_DATA', 'sizeBytes must be a non-negative integer.')
      }
      if (input.sizeBytes > cap) {
        throw new AppStoreError('PAYLOAD_TOO_LARGE', `Binary handle exceeds ${cap} byte limit.`)
      }
      if (!isSha256Hex(input.digest)) {
        throw new AppStoreError('INVALID_DATA', 'digest must be a 64-character lowercase SHA-256 hex string.')
      }
      if (input.handleId !== undefined && (typeof input.handleId !== 'string' || !input.handleId.trim() || input.handleId.length > 256)) {
        throw new AppStoreError('INVALID_DATA', 'Invalid binary file handleId.')
      }
      const updatedAt = Date.now()
      const meta: StoredFileMeta = {
        partitionId,
        installationId,
        path,
        mime,
        sizeBytes: input.sizeBytes,
        digest: input.digest,
        kind: 'binary',
        ...(input.handleId !== undefined ? { handleId: input.handleId } : {}),
        updatedAt,
      }
      // Store a lightweight metadata-only stub in 'files' so key-only list() sees binary handles too.
      const stub: StoredFile = {
        partitionId,
        installationId,
        path,
        mime,
        sizeBytes: input.sizeBytes,
        digest: input.digest,
        kind: 'binary',
        ...(input.handleId !== undefined ? { handleId: input.handleId } : {}),
        updatedAt,
      }
      await this.backend.putMany([
        { store: 'files', key: fileKey(partitionId, installationId, path), value: stub },
        { store: 'meta', key: fileMetaKey(partitionId, installationId, path), value: meta },
      ])
      return toPublicFileMeta(meta)
    },
  }

  readonly outbox = {
    enqueue: async (
      input: Omit<OutboxEntry, 'id' | 'createdAt' | 'attempts' | 'status'> & { id?: string },
    ): Promise<OutboxEntry> => {
      await this.assertPartitionActive(input.partitionId)
      validateJsonValue(input.payload)
      const entry: OutboxEntry = {
        ...input,
        id: input.id ?? generateId('outbox'),
        createdAt: Date.now(),
        attempts: 0,
        status: 'pending',
      }
      await this.backend.put('outbox', outboxKey(entry.partitionId, entry.id), entry)
      return entry
    },
    list: async (partitionId: string, installationId?: string): Promise<OutboxEntry[]> => {
      await this.assertPartitionActive(partitionId)
      const all = await this.backend.getAll<OutboxEntry>('outbox')
      return all
        .map(([, entry]) => entry)
        .filter(e => e.partitionId === partitionId && (!installationId || e.installationId === installationId))
        .sort((a, b) => a.createdAt - b.createdAt)
    },
    ack: async (partitionId: string, id: string): Promise<void> => {
      await this.assertPartitionActive(partitionId)
      await this.backend.delete('outbox', outboxKey(partitionId, id))
    },
    fail: async (partitionId: string, id: string, error: string): Promise<void> => {
      await this.assertPartitionActive(partitionId)
      const key = outboxKey(partitionId, id)
      const entry = await this.backend.get<OutboxEntry>('outbox', key)
      if (!entry) return
      await this.backend.put('outbox', key, { ...entry, attempts: entry.attempts + 1, status: 'failed', lastError: error })
    },
    clear: async (partitionId: string, installationId?: string): Promise<void> => {
      const all = await this.backend.getAll<OutboxEntry>('outbox')
      const toDelete = all
        .filter(([, e]) => e.partitionId === partitionId && (!installationId || e.installationId === installationId))
        .map(([key]) => ({ store: 'outbox' as const, key }))
      await this.backend.deleteMany(toDelete)
    },
  }

  readonly changes = {
    list: async (partitionId: string, installationId: string, afterSeq = 0, limit = 200): Promise<ChangeEntry[]> => {
      await this.assertPartitionActive(partitionId)
      const all = await this.backend.getAll<ChangeEntry>('changes')
      return all
        .map(([, entry]) => entry)
        .filter(e => e.partitionId === partitionId && e.installationId === installationId && e.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
    },
    subscribe: (
      partitionId: string,
      installationId: string,
      collection: string,
      listener: (event: DbChangeEvent) => void,
    ): (() => void) => {
      const key = JSON.stringify([partitionId, installationId, collection])
      let set = this.changeListeners.get(key)
      if (!set) {
        set = new Set()
        this.changeListeners.set(key, set)
      }
      set.add(listener)
      return () => {
        const current = this.changeListeners.get(key)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) this.changeListeners.delete(key)
      }
    },
  }

  readonly releases = {
    put: async (release: ReleaseEntry): Promise<ReleaseEntry> => {
      assertUtf8Limit(release.compiledHtml, MAX_PAYLOAD_BYTES, 'Compiled release HTML exceeds 2 MiB UTF-8 limit.')
      await this.backend.put('releases', release.releaseId, release)
      return release
    },
    get: async (releaseId: string): Promise<ReleaseEntry | null> => {
      return (await this.backend.get<ReleaseEntry>('releases', releaseId)) ?? null
    },
    listByApp: async (appId: string): Promise<ReleaseEntry[]> => {
      const all = await this.backend.getAll<ReleaseEntry>('releases')
      return all
        .map(([, r]) => r)
        .filter(r => r.appId === appId)
        .sort((a, b) => a.version - b.version)
    },
    delete: async (releaseId: string): Promise<boolean> => {
      const existing = await this.backend.get<ReleaseEntry>('releases', releaseId)
      if (!existing) return false
      await this.backend.delete('releases', releaseId)
      return true
    },
  }

  readonly installations = {
    put: async (entry: InstallationEntry): Promise<InstallationEntry> => {
      await this.assertPartitionActive(entry.partitionId)
      await this.backend.put('installations', installKey(entry.partitionId, entry.installationId), entry)
      return entry
    },
    get: async (partitionId: string, installationId: string): Promise<InstallationEntry | null> => {
      await this.assertPartitionActive(partitionId)
      return (await this.backend.get<InstallationEntry>('installations', installKey(partitionId, installationId))) ?? null
    },
    list: async (partitionId?: string): Promise<InstallationEntry[]> => {
      if (partitionId) await this.assertPartitionActive(partitionId)
      const all = await this.backend.getAll<InstallationEntry>('installations')
      return all
        .map(([, e]) => e)
        .filter(e => !partitionId || e.partitionId === partitionId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
    },
    delete: async (partitionId: string, installationId: string): Promise<boolean> => {
      await this.assertPartitionActive(partitionId)
      const key = installKey(partitionId, installationId)
      const existing = await this.backend.get<InstallationEntry>('installations', key)
      if (!existing) return false
      await this.backend.delete('installations', key)
      return true
    },
  }

  readonly partitions = {
    register: async (
      input: Omit<PartitionMeta, 'status' | 'updatedAt'> & { status?: PartitionStatus },
    ): Promise<PartitionMeta> => {
      const existing = await this.backend.get<PartitionMeta>('partitions', input.partitionId)
      const meta: PartitionMeta = {
        ...existing,
        ...input,
        status: input.status ?? existing?.status ?? 'active',
        updatedAt: Date.now(),
      }
      await this.backend.put('partitions', meta.partitionId, meta)
      return meta
    },
    get: async (partitionId: string): Promise<PartitionMeta | null> => {
      return (await this.backend.get<PartitionMeta>('partitions', partitionId)) ?? null
    },
    list: async (): Promise<PartitionMeta[]> => {
      const all = await this.backend.getAll<PartitionMeta>('partitions')
      return all.map(([, meta]) => meta)
    },
    stash: async (partitionId: string): Promise<void> => {
      const meta = await this.backend.get<PartitionMeta>('partitions', partitionId)
      if (!meta || meta.status === 'wiped') return
      await this.backend.put('partitions', partitionId, {
        ...meta,
        status: 'stashed',
        stashedAt: Date.now(),
        updatedAt: Date.now(),
      } satisfies PartitionMeta)
    },
    restore: async (partitionId: string): Promise<void> => {
      const meta = await this.backend.get<PartitionMeta>('partitions', partitionId)
      if (!meta) throw new AppStoreError('NOT_FOUND', `Partition "${partitionId}" not found.`)
      if (meta.status === 'wiped') {
        throw new AppStoreError('PARTITION_WIPED', `Cannot restore permanently wiped partition "${partitionId}".`)
      }
      await this.backend.put('partitions', partitionId, {
        ...meta,
        status: 'active',
        stashedAt: undefined,
        updatedAt: Date.now(),
      } satisfies PartitionMeta)
    },
    wipe: async (partitionId: string): Promise<void> => {
      const ops: Array<{ store: StoreKey; key: string }> = []
      const [records, fileKeys, outbox, changes, installations, metaKeys] = await Promise.all([
        this.backend.getAll<StoredRecord>('records'),
        this.backend.listKeys('files', partitionFileKeyRange(partitionId)),
        this.backend.getAll<OutboxEntry>('outbox'),
        this.backend.getAll<ChangeEntry>('changes'),
        this.backend.getAll<InstallationEntry>('installations'),
        this.backend.listKeys('meta'),
      ])
      const metaFilePrefix = partitionFileMetaPrefix(partitionId)
      for (const [key, r] of records) if (r.partitionId === partitionId) ops.push({ store: 'records', key })
      for (const key of fileKeys) {
        const parsed = parseFileKey(key)
        if (parsed && parsed[0] === partitionId) ops.push({ store: 'files', key })
      }
      for (const [key, o] of outbox) if (o.partitionId === partitionId) ops.push({ store: 'outbox', key })
      for (const [key, c] of changes) if (c.partitionId === partitionId) ops.push({ store: 'changes', key })
      for (const [key, i] of installations) if (i.partitionId === partitionId) ops.push({ store: 'installations', key })
      for (const key of metaKeys) {
        if (key.startsWith(`migrated:${partitionId}:`) || key.startsWith(metaFilePrefix)) {
          ops.push({ store: 'meta', key })
        }
      }
      await this.backend.deleteMany(ops)
      const meta = await this.backend.get<PartitionMeta>('partitions', partitionId)
      if (meta) {
        await this.backend.put('partitions', partitionId, {
          ...meta,
          status: 'wiped',
          stashedAt: undefined,
          updatedAt: Date.now(),
        } satisfies PartitionMeta)
      }
    },
  }

  readonly meta = {
    get: async <T = unknown>(key: string): Promise<T | undefined> => this.backend.get<T>('meta', key),
    set: async (key: string, value: unknown): Promise<void> => this.backend.put('meta', key, value),
    delete: async (key: string): Promise<void> => this.backend.delete('meta', key),
  }
}

/**
 * C12 State Lifecycle Manager:
 * - Enforces ownership separation: 'account' vs 'device' (Personal Mode) vs 'nobody' (ephemeral cache).
 * - `401 session_revoked`: stashes the account's partitions aside intact until the SAME `accountId` re-authenticates.
 * - `401 account_deleted`: wipes the account's partitions permanently.
 * - Personal Mode ('device' ownership) is strictly isolated and untouched by account auth/delete events.
 */
export class StateLifecycleManager {
  constructor(private readonly store: AppDataStore) {}

  async registerAccountPartition(server: string, instance: string, accountId: string): Promise<PartitionMeta> {
    const partitionId = accountPartitionId(server, instance, accountId)
    return this.store.partitions.register({
      partitionId,
      ownership: 'account',
      accountId,
      server,
      instance,
    })
  }

  async registerPersonalPartition(deviceId = 'local'): Promise<PartitionMeta> {
    const partitionId = personalPartitionId(deviceId)
    return this.store.partitions.register({
      partitionId,
      ownership: 'device',
    })
  }

  async registerEphemeralPartition(tag = 'default'): Promise<PartitionMeta> {
    const partitionId = ephemeralPartitionId(tag)
    return this.store.partitions.register({
      partitionId,
      ownership: 'nobody',
    })
  }

  /**
   * Handles HTTP 401 auth lifecycle transitions per C12 specification.
   */
  async handleAuthError(
    accountId: string,
    status: number,
    code: 'session_revoked' | 'account_deleted',
  ): Promise<{ action: 'stashed' | 'wiped' | 'ignored'; affectedPartitions: string[] }> {
    if (status !== 401) return { action: 'ignored', affectedPartitions: [] }
    if (code === 'session_revoked') {
      const affectedPartitions = await this.onSessionRevoked(accountId)
      return { action: 'stashed', affectedPartitions }
    }
    if (code === 'account_deleted') {
      const affectedPartitions = await this.onAccountDeleted(accountId)
      return { action: 'wiped', affectedPartitions }
    }
    return { action: 'ignored', affectedPartitions: [] }
  }

  /**
   * `401 session_revoked`: stashes all 'account' partitions for `accountId` intact
   * (locking active reads/writes while preserving user data & outbox for re-auth)
   * and clears disposable 'nobody' caches. NEVER touches 'device' (Personal Mode) partitions.
   */
  async onSessionRevoked(accountId: string): Promise<string[]> {
    const all = await this.store.partitions.list()
    const affected: string[] = []
    for (const part of all) {
      if (part.ownership === 'account' && part.accountId === accountId && part.status === 'active') {
        await this.store.partitions.stash(part.partitionId)
        affected.push(part.partitionId)
      } else if (part.ownership === 'nobody' && part.status !== 'wiped') {
        await this.store.partitions.wipe(part.partitionId)
      }
    }
    return affected
  }

  /**
   * Restores stashed partitions ONLY when the SAME `accountId` re-authenticates.
   * Different accounts cannot access or unlock another account's stashed partitions.
   */
  async onReauthenticate(accountId: string): Promise<string[]> {
    const all = await this.store.partitions.list()
    const restored: string[] = []
    for (const part of all) {
      if (part.ownership === 'account' && part.accountId === accountId && part.status === 'stashed') {
        await this.store.partitions.restore(part.partitionId)
        restored.push(part.partitionId)
      }
    }
    return restored
  }

  /**
   * `401 account_deleted`: permanently wipes all partitions owned by `accountId`.
   * NEVER touches 'device' (Personal Mode) or other accounts' partitions.
   */
  async onAccountDeleted(accountId: string): Promise<string[]> {
    const all = await this.store.partitions.list()
    const wiped: string[] = []
    for (const part of all) {
      if (part.ownership === 'account' && part.accountId === accountId) {
        await this.store.partitions.wipe(part.partitionId)
        wiped.push(part.partitionId)
      } else if (part.ownership === 'nobody' && part.status !== 'wiped') {
        await this.store.partitions.wipe(part.partitionId)
      }
    }
    return wiped
  }
}

export type LegacyProjectSnapshot = {
  record?: {
    id: string
    revision: number
    updatedAt: number
    draft?: { title: string; kind: 'web' | 'react' | 'plugin'; entry: string }
    versions?: Array<{
      number: number
      createdAt: number
      compiledHtml?: string
      contentDigest?: string
      sdkVersion?: number
      reactRuntimeVersion?: string
      project: { title: string; kind: 'web' | 'react' | 'plugin'; entry: string }
    }>
  }
  data?: {
    generation: number
    value: {
      state: Record<string, unknown>
      tables: Record<string, Record<string, unknown>>
      files: Record<string, string>
      functions?: Record<string, Record<string, unknown>>
    }
  }
}

async function readLegacyFromIndexedDb(
  scope: string,
  projectId: string,
  dbName: string = LEGACY_PROJECTS_DB_NAME,
): Promise<LegacyProjectSnapshot | null> {
  if (!globalThis.indexedDB) return null
  return new Promise<LegacyProjectSnapshot | null>((resolve, reject) => {
    const req = globalThis.indexedDB.open(dbName, 1)
    let created = false
    req.onupgradeneeded = () => {
      created = true
      if (!req.result.objectStoreNames?.contains?.(LEGACY_PROJECTS_STORE_NAME)) {
        req.result.createObjectStore(LEGACY_PROJECTS_STORE_NAME)
      }
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      if (created || !db.objectStoreNames?.contains?.(LEGACY_PROJECTS_STORE_NAME)) {
        db.close()
        resolve(null)
        return
      }
      const tx = db.transaction(LEGACY_PROJECTS_STORE_NAME, 'readonly')
      const store = tx.objectStore(LEGACY_PROJECTS_STORE_NAME)
      const rRecord = store.get([scope, 'record', projectId])
      const rData = store.get([scope, 'data', projectId])
      tx.onabort = () => {
        db.close()
        reject(tx.error ?? new Error('Failed to read legacy vb-light-projects IndexedDB'))
      }
      tx.oncomplete = () => {
        db.close()
        if (!rRecord.result && !rData.result) resolve(null)
        else resolve({ record: rRecord.result, data: rData.result })
      }
    }
  })
}

function readLegacyFromLocalStorage(scope: string, projectId: string): LegacyProjectSnapshot | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null
    const key = `${LEGACY_PROJECTS_DB_NAME}:${JSON.stringify(scope)}:${projectId}`
    const raw = globalThis.localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'number' || !parsed || typeof parsed !== 'object') return null
    return { record: parsed.record, data: parsed.data }
  } catch {
    return null
  }
}

export type LegacyMigrationResult = {
  migrated: boolean
  alreadyMigrated: boolean
  recordsMigrated: number
  filesMigrated: number
  functionsMigrated: number
}

/**
 * Lazy, idempotent, rollback-safe migration from legacy `vb-light-projects` IndexedDB/localStorage
 * into unified `vb-app-data`.
 *
 * - Never deletes or mutates legacy `vb-light-projects` data (full rollback safety).
 * - Commits migration marker only after all copies succeed (idempotent on repeat calls).
 * - Preserves arbitrary JSON values (including arrays in tables like `trips/current`).
 */
export async function migrateLegacyProject(options: {
  scope: string
  projectId: string
  partitionId: string
  installationId?: string
  ownership?: OwnershipClass
  store: AppDataStore
  legacyDbName?: string
  readLegacy?: (scope: string, projectId: string) => Promise<LegacyProjectSnapshot | null>
}): Promise<LegacyMigrationResult> {
  const { scope, projectId, partitionId, store } = options
  const installationId = options.installationId ?? projectId
  const markerKey = `migrated:${partitionId}:${scope}:${projectId}`

  const existingMarker = await store.meta.get<{ migratedAt: number }>(markerKey)
  if (existingMarker) {
    return { migrated: false, alreadyMigrated: true, recordsMigrated: 0, filesMigrated: 0, functionsMigrated: 0 }
  }

  const snapshot = options.readLegacy
    ? await options.readLegacy(scope, projectId)
    : ((await readLegacyFromIndexedDb(scope, projectId, options.legacyDbName)) ?? readLegacyFromLocalStorage(scope, projectId))

  if (!snapshot || (!snapshot.record && !snapshot.data)) {
    return { migrated: false, alreadyMigrated: false, recordsMigrated: 0, filesMigrated: 0, functionsMigrated: 0 }
  }

  let recordsMigrated = 0
  let filesMigrated = 0
  let functionsMigrated = 0

  const data = snapshot.data?.value
  if (data) {
    if (data.state && Object.keys(data.state).length > 0) {
      const existing = await store.get(partitionId, installationId, '__state', 'root')
      if (!existing) {
        await store.put(partitionId, installationId, '__state', 'root', data.state)
        recordsMigrated++
      }
    }
    for (const [table, rows] of Object.entries(data.tables ?? {})) {
      for (const [key, value] of Object.entries(rows ?? {})) {
        const existing = await store.get(partitionId, installationId, table, key)
        if (!existing) {
          await store.put(partitionId, installationId, table, key, value)
          recordsMigrated++
        }
      }
    }
    for (const [path, content] of Object.entries(data.files ?? {})) {
      const existing = await store.files.read(partitionId, installationId, path)
      if (existing === null) {
        await store.files.write(partitionId, installationId, path, content)
        filesMigrated++
      }
    }
    for (const [fnName, fnState] of Object.entries(data.functions ?? {})) {
      const existing = await store.get(partitionId, installationId, '__functions', fnName)
      if (!existing) {
        await store.put(partitionId, installationId, '__functions', fnName, fnState)
        functionsMigrated++
      }
    }
  }

  const latestVersion = snapshot.record?.versions?.at(-1)
  const releaseId = latestVersion ? `${projectId}@v${latestVersion.number}` : `${projectId}@draft`
  const existingInstall = await store.installations.get(partitionId, installationId)
  if (!existingInstall) {
    await store.installations.put({
      installationId,
      appId: projectId,
      releaseId,
      scope,
      partitionId,
      ownership: options.ownership ?? (partitionId.startsWith('device:') ? 'device' : 'account'),
      installedAt: latestVersion?.createdAt ?? snapshot.record?.updatedAt ?? Date.now(),
      updatedAt: snapshot.record?.updatedAt ?? Date.now(),
      state: 'installed',
    })
  }

  await store.meta.set(markerKey, {
    migratedAt: Date.now(),
    sourceDb: options.legacyDbName ?? LEGACY_PROJECTS_DB_NAME,
    recordsMigrated,
    filesMigrated,
    functionsMigrated,
  })

  return { migrated: true, alreadyMigrated: false, recordsMigrated, filesMigrated, functionsMigrated }
}

/**
 * Adapts an AppDataStore + optional action/plugin handlers into an AppSdkTransport for `createAppSdk`.
 */
export function createStoreTransport(options: {
  store: AppDataStore
  partitionId: string
  installationId: string
  onAction?: (name: string, input: unknown) => Promise<unknown>
  onPlugin?: (name: string, input: unknown) => Promise<unknown>
}): AppSdkTransport {
  const { store, partitionId, installationId, onAction, onPlugin } = options
  return {
    async call<T = unknown>(op: string, ...args: unknown[]): Promise<T> {
      switch (op) {
        case 'app.db.get':
          return (await store.get(partitionId, installationId, args[0] as string, args[1] as string)) as T
        case 'app.db.list':
          return (await store.list(partitionId, installationId, args[0] as string, args[1] as DbListOptions | undefined)) as T
        case 'app.db.insert': {
          const collection = args[0] as string
          const id = args.length >= 3 ? (args[1] as string) : generateId('rec')
          const body = args.length >= 3 ? args[2] : args[1]
          return (await store.insert(partitionId, installationId, collection, id, body)) as T
        }
        case 'app.db.put':
          return (await store.put(partitionId, installationId, args[0] as string, args[1] as string, args[2])) as T
        case 'app.db.update':
          return (await store.update(
            partitionId,
            installationId,
            args[0] as string,
            args[1] as string,
            args[2],
            args[3] as DbUpdateOptions | undefined,
          )) as T
        case 'app.db.delete':
          return (await store.delete(partitionId, installationId, args[0] as string, args[1] as string)) as T
        case 'app.db.batch':
          return { results: await store.batch(partitionId, installationId, args[0] as DbBatchOp[]) } as T
        case 'app.files.list':
          return (await store.files.list(partitionId, installationId, args[0] as string | undefined)) as T
        case 'app.files.read':
          return (await store.files.read(partitionId, installationId, args[0] as string)) as T
        case 'app.files.write':
          await store.files.write(
            partitionId,
            installationId,
            args[0] as string,
            args[1] as string,
            args[2] as AppFileWriteOptions | undefined,
          )
          return undefined as T
        case 'app.files.remove':
          await store.files.remove(partitionId, installationId, args[0] as string)
          return undefined as T
        case 'app.files.stat':
          return (await store.files.stat(partitionId, installationId, args[0] as string)) as T
        case 'app.action.invoke':
          if (!onAction) throw new Error(`Action handler not configured for "${String(args[0])}"`)
          return (await onAction(args[0] as string, args[1])) as T
        case 'app.plugin.invoke':
          if (!onPlugin) throw new Error(`Plugin handler not configured for "${String(args[0])}"`)
          return (await onPlugin(args[0] as string, args[1])) as T
        default:
          throw new Error(`Unsupported App SDK operation: ${op}`)
      }
    },
    subscribe(collection: string, listener: (event: DbChangeEvent) => void): () => void {
      return store.changes.subscribe(partitionId, installationId, collection, listener)
    },
  }
}
