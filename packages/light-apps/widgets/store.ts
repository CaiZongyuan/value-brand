import * as z from 'zod/mini'
import { links, type SyncLinks } from '../sync-links.ts'
import { widgetLimits, type Widget, type WidgetSource, type WidgetState } from './types.ts'

const databaseName = 'vb-light-widgets'
const storeName = 'widgets'
const maxBytes = 2 * 1024 * 1024
const storageError = '无法读写本机应用，请检查浏览器存储权限和可用空间后重试。'
const encoder = new TextEncoder()

function fits(value: string, bytes: number) {
  return value.length <= bytes && encoder.encode(value).byteLength <= bytes
}

function serialize(value: object) {
  const raw = JSON.stringify(value)
  if (!fits(raw, maxBytes)) throw new Error('应用内容超过大小限制。')
  return raw
}

const idSchema = z.string().check(z.regex(/\S/))
const positive = z.int().check(z.positive())
const timestamp = z.int().check(z.nonnegative())
const versionSchema = z.strictObject({
  version: positive,
  createdAt: timestamp,
  title: z.string().check(z.regex(/\S/), z.maxLength(widgetLimits.title)),
  html: z.string().check(z.regex(/\S/), z.refine(html => fits(html, widgetLimits.html))),
  request: z.string().check(z.maxLength(widgetLimits.request)),
})
// Bound untrusted collections before validating every version and nested JSON value.
export const versions = z.pipe(
  z.custom<unknown[]>(value => Array.isArray(value) && value.length > 0 && value.length <= widgetLimits.versions),
  z.array(versionSchema).check(z.refine(history => history.every((entry, index) => {
    const previous = history[index - 1]
    return !previous || (entry.version === previous.version + 1 && entry.createdAt >= previous.createdAt)
  }))),
)
export const stateSchema = z.pipe(z.custom<WidgetState>(state => {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false
  try {
    const raw = JSON.stringify(state, (key, value) => {
      // Zod records silently drop this key, which would change the saved state.
      if (key === '__proto__') throw new Error()
      return value
    })
    return fits(raw, widgetLimits.state)
  } catch {
    return false
  }
}), z.record(z.string(), z.json()))
const widgetSchema = z.strictObject({ id: idSchema, revision: positive, updatedAt: timestamp, versions, state: stateSchema,
  origin: z.optional(idSchema), sync: z.optional(links) })
const backupSchema = z.strictObject({ type: z.literal('fioly-widget'), version: z.literal(1), versions, state: stateSchema })

export class WidgetConflict extends Error {
  constructor() {
    super('应用已被修改或删除，请重新打开后再试。')
    this.name = 'WidgetConflict'
  }
}

export function newId() {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
}

function partition(scope: string) {
  if (typeof scope !== 'string' || !scope.trim()) throw new Error('缺少本机应用的存储范围。')
  return databaseName + ':' + JSON.stringify(scope) + ':'
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    let blocked = false
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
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

// Pin the first available backend so a failed open never creates a second, empty library.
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
    if (error instanceof WidgetConflict) throw error
    if (error instanceof z.core.$ZodError || error instanceof SyntaxError) throw new Error('本机应用内容无效。')
    throw new Error(storageError, { cause: error })
  }
}

export async function listWidgets(scope: string): Promise<Widget[]> {
  function indexed() {
    const range = IDBKeyRange.bound([scope], [scope, []], false, true)
    return transact('readonly', store => store.getAll(range), raw => z.array(widgetSchema).parse(raw))
  }
  function fallback(prefix: string) {
    const widgets: Widget[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(prefix)) continue
      const widget = widgetSchema.parse(JSON.parse(localStorage.getItem(key)!))
      if (prefix + widget.id !== key) throw new Error(storageError)
      widgets.push(widget)
    }
    return widgets
  }
  const widgets = await withStorage(scope, indexed, fallback)
  return widgets.sort((a, b) => b.updatedAt - a.updatedAt)
}

type StoredWidget = Widget & { origin?: string }
type Change = (current: StoredWidget | undefined) => StoredWidget | undefined

async function access(scope: string, id: string, change?: Change): Promise<Widget | undefined> {
  if (!idSchema.safeParse(id).success) throw new Error('应用标识无效。')
  function apply(raw: unknown, write: (next: Widget | undefined) => void) {
    const current = raw === undefined ? undefined : widgetSchema.parse(raw)
    if (current && current.id !== id) throw new Error(storageError)
    if (!change) return current
    const next = change(current)
    if (next !== current) write(next)
    return next
  }

  function indexed() {
    const key = [scope, id]
    return transact(change ? 'readwrite' : 'readonly', store => store.get(key), (raw, store) => {
      return apply(raw, next => {
        if (!next) return store.delete(key)
        serialize(next)
        store.put(next, key)
      })
    })
  }

  function fallback(prefix: string) {
    const key = prefix + id
    const raw = localStorage.getItem(key)
    return apply(raw === null ? undefined : JSON.parse(raw), next => {
      if (next) localStorage.setItem(key, serialize(next))
      else localStorage.removeItem(key)
    })
  }

  const result = await withStorage(scope, indexed, fallback)
  if (change) notify(scope)
  return result
}

export function getWidget(scope: string, id: string): Promise<Widget | undefined> {
  return access(scope, id)
}

async function writeWidget(
  scope: string, base: Widget | undefined, state: WidgetState,
  history: (current: Widget | undefined, updatedAt: number) => Widget['versions'],
  draftId?: string, origin?: string,
): Promise<Widget> {
  const id = base?.id ?? draftId ?? newId()
  const revision = base?.revision
  const snapshot = stateSchema.safeParse(state)
  if (!snapshot.success) throw new Error('应用数据无效或超出大小限制。')
  const saved = await access(scope, id, current => {
    // A second acknowledgement of the same first save must never overwrite later edits.
    if (!base && origin && current?.origin === origin) return current
    if ((base && !current) || current?.revision !== revision) throw new WidgetConflict()
    const updatedAt = timestamp.parse(Math.max(Date.now(), (current?.updatedAt ?? 0) + 1))
    return {
      id, revision: positive.parse((current?.revision ?? 0) + 1), updatedAt,
      ...((current?.origin || origin) && { origin: current?.origin ?? origin }),
      ...(current?.sync && { sync: current.sync }),
      versions: history(current, updatedAt), state: snapshot.data,
    }
  })
  return saved!
}

export async function publishWidget(
  scope: string, base: Widget | undefined, source: WidgetSource, request: string, state: WidgetState,
  draftId?: string, origin?: string,
): Promise<Widget> {
  const { title, html } = source
  return writeWidget(scope, base, state, (current, updatedAt) => {
    const history = current?.versions ?? []
    const previous = history.at(-1)
    const version = (previous?.version ?? 0) + 1
    const createdAt = Math.max(updatedAt, previous?.createdAt ?? 0)
    const entry = versionSchema.parse({ title, html, request, version, createdAt })
    return [...history, entry].slice(-widgetLimits.versions)
  }, draftId, origin)
}

export function saveWidgetState(scope: string, base: Widget, state: WidgetState): Promise<Widget> {
  return writeWidget(scope, base, state, current => current!.versions)
}

export async function applyWidgetCopy(scope: string, id: string, base: Widget | undefined, sync: SyncLinks,
  signal: AbortSignal, change?: Pick<Widget, 'versions' | 'state'>) {
  const result = await access(scope, id, current => {
    signal.throwIfAborted()
    if (current?.revision !== base?.revision || JSON.stringify(current?.sync) !== JSON.stringify(base?.sync)) throw new WidgetConflict()
    if (!change) {
      if (!current) throw new WidgetConflict()
      return { ...current, sync }
    }
    return widgetSchema.parse({ ...current, id, ...change, sync, revision: (current?.revision ?? 0) + 1,
      updatedAt: Math.max(Date.now(), (current?.updatedAt ?? 0) + 1) })
  })
  return result!
}

export async function removeWidget(scope: string, base: Widget): Promise<void> {
  const { id, revision } = base
  await access(scope, id, current => {
    if (!current || current.revision !== revision) throw new WidgetConflict()
    return undefined
  })
}

export function exportWidget(widget: Widget): string {
  return serialize(backupSchema.parse({
    type: 'fioly-widget', version: 1, versions: widget.versions, state: widget.state,
  }))
}

export async function importWidget(scope: string, raw: string): Promise<Widget> {
  let data: z.infer<typeof backupSchema>
  try {
    if (typeof raw !== 'string' || !fits(raw, maxBytes)) throw new Error()
    data = backupSchema.parse(JSON.parse(raw))
  } catch {
    throw new Error('应用文件格式、大小或版本无效。')
  }
  return writeWidget(scope, undefined, data.state, () => data.versions)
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

function notify(scope: string) {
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

export function subscribeWidgets(scope: string, notify: () => void): () => void {
  const name = partition(scope)
  const bus = channel(name)
  const listener = () => notify()
  const storage = (event: StorageEvent) => {
    if (event.key === name ? event.newValue !== null : event.key?.startsWith(name)) notify()
  }
  changes.addEventListener(name, listener)
  if (bus) bus.onmessage = event => { if (event.data !== sender) notify() }
  else globalThis.window?.addEventListener('storage', storage)
  return () => {
    changes.removeEventListener(name, listener)
    bus?.close()
    globalThis.window?.removeEventListener('storage', storage)
  }
}
