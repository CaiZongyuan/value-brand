import * as z from 'zod/mini'
import { listLimits } from './limits.ts'

export { listLimits }

const id = z.string().check(z.minLength(1), z.refine(value => [...value].length <= 1024))
const title = z.string().check(z.regex(/\S/), z.maxLength(listLimits.title))
const text = z.string().check(z.regex(/\S/), z.maxLength(listLimits.item))
const draft = z.string().check(z.maxLength(listLimits.item))
const revision = z.int().check(z.positive())
const item = { text, checked: z.boolean() }
const seedSchema = z.object({ title, items: z.array(text).check(z.maxLength(listLimits.count)) })
const backupSchema = z.strictObject({
  type: z.literal('fioly-list'), version: z.literal(1), title, draft,
  items: z.array(z.strictObject(item)).check(z.maxLength(listLimits.count)),
})
const listSchema = z.object({
  id, title, draft, saved: z.boolean(), revision, updatedAt: z.int().check(z.nonnegative()),
  items: z.array(z.object({ id, ...item })).check(
    z.maxLength(listLimits.count),
    z.refine(items => new Set(items.map(entry => entry.id)).size === items.length),
  ),
})

export type ListSeed = z.infer<typeof seedSchema>
export type LocalList = z.infer<typeof listSchema>

export class ListConflict extends Error {
  constructor() {
    super('清单已被修改或删除，请重新打开后再试。')
    this.name = 'ListConflict'
  }
}

const databaseName = 'vb-light-apps'
const storeName = 'lists'
const storageError = '无法读写本机清单，请检查浏览器存储权限和可用空间后重试。'

function newId() {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
}

export function newListItem(text: string) {
  return { id: newId(), text, checked: false }
}

function partition(scope: string) {
  if (typeof scope !== 'string' || !scope) throw new Error('缺少本机清单的存储范围。')
  return databaseName + ':' + JSON.stringify(scope) + ':'
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    let blocked = false
    request.onupgradeneeded = () => request.result.createObjectStore(storeName).createIndex('saved', 'savedIn')
    request.onblocked = () => {
      blocked = true
      reject(new Error(storageError))
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
  })
}

async function transact<T>(
  mode: IDBTransactionMode,
  read: (store: IDBObjectStore) => IDBRequest,
  apply: (raw: unknown, store: IDBObjectStore) => T,
) {
  const db = await openDatabase()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      const request = read(store)
      let result: T
      tx.onabort = () => reject(tx.error)
      tx.oncomplete = () => resolve(result)
      request.onsuccess = () => {
        try {
          result = apply(request.result, store)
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

// Keep the same backing store across reloads. A failed transaction must never start a second, empty collection.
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
    if (error instanceof ListConflict) throw error
    if (error instanceof z.core.$ZodError || error instanceof SyntaxError) throw new Error('本机清单内容无效。')
    throw new Error(storageError, { cause: error })
  }
}

// Deletion retains only the last revision. A later seed for the same source must advance past every old editor.
type Stored = LocalList | number
type Change = (current: LocalList | undefined, lastRevision: number) => Stored

function decode(raw: unknown): Stored {
  return typeof raw === 'number' ? revision.parse(raw) : listSchema.parse(raw)
}

async function access(scope: string, listId: string, change?: Change) {
  if (!id.safeParse(listId).success) throw new Error('清单标识无效。')
  let changed = false
  function apply(raw: unknown, put: (record: Stored) => void) {
    const record = raw === undefined ? undefined : decode(raw)
    const current = typeof record === 'number' ? undefined : record
    if (current && current.id !== listId) throw new Error(storageError)
    if (!change) return current
    const lastRevision = typeof record === 'number' ? record : current?.revision ?? 0
    const next = change(current, lastRevision)
    if (next !== current) {
      put(next)
      changed = true
    }
    return typeof next === 'number' ? undefined : next
  }

  function indexed() {
    const key = [scope, listId]
    return transact(change ? 'readwrite' : 'readonly', store => store.get(key), (raw, store) => {
      return apply(raw, next => {
        const saved = typeof next !== 'number' && next.saved
        store.put(saved ? { ...next, savedIn: scope } : next, key)
      })
    })
  }

  function fallback(prefix: string) {
    const key = prefix + listId
    const raw = localStorage.getItem(key)
    return apply(raw === null ? undefined : JSON.parse(raw), next => localStorage.setItem(key, JSON.stringify(next)))
  }

  const result = await withStorage(scope, indexed, fallback)
  if (changed) notify(scope, listId)
  return result
}

export async function openList(scope: string, id: string, seed?: ListSeed): Promise<LocalList | undefined> {
  if (seed === undefined) return access(scope, id)
  const parsed = seedSchema.safeParse(seed)
  return access(scope, id, (current, lastRevision) => {
    if (current) return current
    if (!parsed.success) throw parsed.error
    return {
      id, title: parsed.data.title, draft: '', saved: false, updatedAt: Date.now(), revision: lastRevision + 1,
      items: parsed.data.items.map(newListItem),
    }
  })
}

export async function saveList(scope: string, value: LocalList): Promise<LocalList> {
  const parsed = listSchema.safeParse(value)
  if (!parsed.success) throw new Error('清单内容无效。')
  const snapshot = parsed.data
  const saved = await access(scope, snapshot.id, current => {
    if (!current || current.revision !== snapshot.revision) throw new ListConflict()
    return { ...snapshot, revision: current.revision + 1, updatedAt: Math.max(Date.now(), current.updatedAt + 1) }
  })
  return saved!
}

export async function deleteList(scope: string, id: string, revision: number): Promise<void> {
  await access(scope, id, current => {
    if (!current || current.revision !== revision) throw new ListConflict()
    return current.revision
  })
}

export async function discardTemporaryLists(scope: string) {
  if (!globalThis.indexedDB && !localStorage.getItem(databaseName)) return
  function indexed() {
    // A one-part key prefix through the first array-valued suffix covers this scope's string ids.
    const range = IDBKeyRange.bound([scope], [scope, []], false, true)
    return transact('readwrite', store => store.getAll(range), (raw, store) => {
      for (const value of raw as Stored[]) {
        if (typeof value !== 'number' && !value.saved) store.put(value.revision, [scope, value.id])
      }
    })
  }
  function fallback(prefix: string) {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      const value = decode(JSON.parse(localStorage.getItem(key)!))
      if (typeof value !== 'number' && !value.saved) localStorage.setItem(key, JSON.stringify(value.revision))
    }
  }
  await withStorage(scope, indexed, fallback)
}

export async function listApps(scope: string): Promise<LocalList[]> {
  function indexed() {
    return transact('readonly', store => store.index('saved').getAll(scope), raw => z.array(listSchema).parse(raw))
  }

  function fallback(prefix: string) {
    const saved: LocalList[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(prefix)) continue
      const value = decode(JSON.parse(localStorage.getItem(key)!))
      if (typeof value !== 'number' && value.saved) saved.push(value)
    }
    return saved
  }
  const lists = await withStorage(scope, indexed, fallback)
  return lists.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function exportList(value: LocalList): string {
  const { title, items, draft } = value
  return JSON.stringify(backupSchema.parse({
    type: 'fioly-list', version: 1, title, draft, items: items.map(({ text, checked }) => ({ text, checked })),
  }))
}

export async function importList(scope: string, raw: string): Promise<LocalList> {
  let data: z.infer<typeof backupSchema>
  try {
    if (typeof raw !== 'string' || raw.length > 256 * 1024) throw new Error()
    data = backupSchema.parse(JSON.parse(raw))
  } catch {
    throw new Error('清单文件格式或版本无效。')
  }
  const id = newId()
  const copy = await access(scope, id, (current, lastRevision) => {
    if (current || lastRevision) throw new ListConflict()
    return {
      id, title: data.title, draft: data.draft, saved: true, updatedAt: Date.now(), revision: 1,
      items: data.items.map(item => ({ ...item, id: newId() })),
    }
  })
  return copy!
}

export function listSize(value: LocalList): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

const changes = new EventTarget()
const sender = newId()

function channel(name: string) {
  try {
    return new BroadcastChannel(name)
  } catch {
    return undefined
  }
}

function notify(scope: string, listId: string) {
  const name = partition(scope)
  changes.dispatchEvent(new CustomEvent(name, { detail: listId }))
  const bus = channel(name)
  try {
    if (bus) bus.postMessage({ sender, listId })
    else if (!useFallback()) {
      localStorage.setItem(name, sender)
      localStorage.removeItem(name)
    }
  } catch {
    // Notification permissions are independent of the committed write.
  } finally {
    bus?.close()
  }
}

export function subscribeLists(scope: string, onChange: () => void, id?: string): () => void {
  const name = partition(scope)
  const bus = channel(name)
  const changed = (listId: string) => { if (!id || listId === id) onChange() }
  const listener = (event: Event) => changed((event as CustomEvent<string>).detail)
  const storage = (event: StorageEvent) => {
    if (event.key?.startsWith(name) && event.newValue !== null) onChange()
  }
  changes.addEventListener(name, listener)
  if (bus) bus.onmessage = event => { if (event.data?.sender !== sender) changed(event.data?.listId) }
  else globalThis.window?.addEventListener('storage', storage)
  return () => {
    changes.removeEventListener(name, listener)
    bus?.close()
    globalThis.window?.removeEventListener('storage', storage)
  }
}
