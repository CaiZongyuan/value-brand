import { WidgetError } from '../widgets/engine.ts'
import { newId } from '../widgets/store.ts'
import type { ProjectData, ProjectRecord } from './contract.ts'
import type { SyncLinks } from './sync-contract.ts'

const databaseName = 'vb-light-projects'
const storeName = 'projects'
const storageError = '无法读写本机工程，请检查浏览器存储权限和可用空间后重试。'
const changes = new EventTarget()
const sender = newId()

type Row = {
  record: ProjectRecord
  data: { generation: number; value: ProjectData; localFunctions?: boolean }
  trial: { revision: number; value: ProjectData }
  sync: SyncLinks
}
type Field = keyof Row
// Keep only the last revision after deletion so a reused id cannot match an old editor's CAS.
type Write = (change: Partial<Row> | number) => void
type Access<T> = (row: Partial<Record<Field, unknown>>, write: Write) => T

export class ProjectConflict extends Error {
  constructor() {
    super('工程已被修改或删除，请重新打开后再试。')
    this.name = 'ProjectConflict'
  }
}

function partition(scope: string) {
  if (typeof scope !== 'string' || !scope.trim()) throw new Error('缺少工程存储范围。')
  return databaseName + ':' + JSON.stringify(scope) + ':'
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    let blocked = false
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onblocked = () => {
      blocked = true
      reject(new Error(storageError))
    }
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
  })
}

async function transact<T>(
  mode: IDBTransactionMode,
  read: (store: IDBObjectStore) => IDBRequest[],
  apply: (results: unknown[], store: IDBObjectStore) => T,
) {
  const db = await openDatabase()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      const requests = read(store)
      let result: T
      tx.onabort = () => reject(tx.error ?? new Error(storageError))
      tx.oncomplete = () => resolve(result)
      // Requests in the same transaction complete in order. Export reads both rows at one revision.
      requests.at(-1)!.onsuccess = () => {
        try {
          result = apply(requests.map(request => request.result), store)
        } catch (error) {
          tx.abort()
          reject(error)
        }
      }
    })
  } finally {
    db.close()
  }
}

// Once chosen, keep the same backend across retries and reloads, even after a failed open.
function useFallback() {
  const available = !!globalThis.indexedDB
  try {
    const backend = localStorage.getItem(databaseName)
    if (backend) return backend === 'localStorage'
    localStorage.setItem(databaseName, available ? 'indexedDB' : 'localStorage')
  } catch (error) {
    if (!available) throw error
  }
  return !available
}

async function withStorage<T>(scope: string, indexed: () => Promise<T>, fallback: (prefix: string) => T) {
  const prefix = partition(scope)
  try {
    if (!useFallback()) return await indexed()
    if (globalThis.navigator?.locks) return await navigator.locks.request(prefix, async () => fallback(prefix))
    return fallback(prefix)
  } catch (error) {
    if (error instanceof ProjectConflict || error instanceof WidgetError) throw error
    throw new Error(storageError, { cause: error })
  }
}

function localRow(key: string, prefix: string): Row | { record: number } | undefined {
  const raw = localStorage.getItem(key)
  if (raw === null) return undefined
  const row = JSON.parse(raw)
  if (typeof row === 'number') return { record: row }
  if (typeof row?.record?.id !== 'string' || prefix + row.record.id !== key || !row.data) throw new Error(storageError)
  return row as Row
}

export function readRecords(scope: string): Promise<unknown[]> {
  function indexed() {
    const range = IDBKeyRange.bound([scope, 'record'], [scope, 'record', []], false, true)
    return transact('readonly', store => [store.getAll(range)], ([results]) => results as unknown[])
  }
  function fallback(prefix: string) {
    const records: unknown[] = []
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      const row = localRow(key, prefix)
      if (row) records.push(row.record)
    }
    return records
  }
  return withStorage(scope, indexed, fallback)
}

// IndexedDB can update data without copying version history. The fallback keeps both in one atomic setItem.
export async function access<T>(scope: string, id: string, mode: IDBTransactionMode, fields: Field[], apply: Access<T>) {
  if (typeof id !== 'string' || !id.trim()) throw new Error('工程标识无效。')
  function indexed() {
    return transact(mode, store => fields.map(field => store.get([scope, field, id])), (results, store) => {
      const row = Object.fromEntries(fields.map((field, index) => [field, results[index]]))
      return apply(row, change => {
        if (typeof change === 'number') {
          store.put(change, [scope, 'record', id])
          store.delete([scope, 'data', id])
          store.delete([scope, 'trial', id])
          store.delete([scope, 'sync', id])
          return
        }
        for (const [field, value] of Object.entries(change)) {
          if (value === undefined) store.delete([scope, field, id])
          else store.put(value, [scope, field, id])
        }
      })
    })
  }
  function fallback(prefix: string) {
    const key = prefix + id
    const current = localRow(key, prefix)
    return apply(current ?? {}, change => {
      localStorage.setItem(key, JSON.stringify(typeof change === 'number' ? change : { ...current, ...change }))
    })
  }
  return withStorage(scope, indexed, fallback)
}

function dataEvent(scope: string, id: string) {
  return 'data:' + partition(scope) + id
}

export function notifyData(scope: string, id: string) {
  changes.dispatchEvent(new Event(dataEvent(scope, id)))
}

export function subscribeData(scope: string, id: string, listener: () => void) {
  const event = dataEvent(scope, id)
  changes.addEventListener(event, listener)
  return () => changes.removeEventListener(event, listener)
}

function channel(name: string) {
  try { return new BroadcastChannel(name) } catch { return undefined }
}

export function notify(scope: string) {
  const name = partition(scope)
  changes.dispatchEvent(new Event(name))
  const bus = channel(name)
  try {
    if (bus) bus.postMessage(sender)
    else if (!useFallback()) {
      localStorage.setItem(name, sender)
      localStorage.removeItem(name)
    }
  } catch {
    // A notification failure cannot undo a committed write.
  } finally {
    bus?.close()
  }
}

export function subscribeProjects(scope: string, listener: () => void): () => void {
  const name = partition(scope)
  const bus = channel(name)
  const storage = (event: StorageEvent) => {
    if (event.key === name ? event.newValue !== null : event.key?.startsWith(name)) listener()
  }
  changes.addEventListener(name, listener)
  if (bus) bus.onmessage = event => { if (event.data !== sender) listener() }
  else globalThis.window?.addEventListener('storage', storage)
  return () => {
    changes.removeEventListener(name, listener)
    bus?.close()
    globalThis.window?.removeEventListener('storage', storage)
  }
}
