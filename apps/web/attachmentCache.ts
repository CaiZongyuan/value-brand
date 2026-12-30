import { HttpError, type createClient } from '../../packages/client-runtime'

export const cacheCapacity = 64 * 1024 * 1024
const maxEntries = 256
const storeName = 'attachments'
type CachedFile = { path: string; size: number; etag?: string | null }
type Index = { generation: number; files: CachedFile[] }
type RequestFile = ReturnType<typeof createClient>['request']
type Download = { blob: Blob; file: CachedFile }
const downloads = new WeakMap<RequestFile, Map<string, Promise<Download>>>()

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('vb-attachment-cache', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(storeName)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
}

// Keep the account index and its blobs atomic across tabs. Only metadata is read for usage and eviction.
async function transact<T>(scope: string, mode: IDBTransactionMode, operation: (index: Index, store: IDBObjectStore) => T) {
  const db = await openDatabase()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      const read = store.get(scope)
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error)
      read.onsuccess = () => {
        const index: Index = read.result ?? { generation: 0, files: [] }
        result = operation(index, store)
        if (mode === 'readwrite') store.put(index, scope)
      }
    })
  } finally {
    db.close()
  }
}

function total(index: Index) {
  return index.files.reduce((sum, file) => sum + file.size, 0)
}

export function cachedBytes(scope: string) {
  return transact(scope, 'readonly', total)
}

export function clearAttachments(scope: string) {
  return transact(scope, 'readwrite', (index, store) => {
    for (const file of index.files) store.delete([scope, file.path])
    index.files = []
    index.generation++
  })
}

function remember(scope: string, file: CachedFile, blob: Blob, generation: number) {
  return transact(scope, 'readwrite', (index, store) => {
    if (generation !== index.generation || !blob.size || blob.size > cacheCapacity) return
    index.files = index.files.filter(entry => entry.path !== file.path)
    index.files.push(file)
    let bytes = total(index)
    while (bytes > cacheCapacity || index.files.length > maxEntries) {
      const oldest = index.files.shift()!
      store.delete([scope, oldest.path])
      bytes -= oldest.size
    }
    store.put(blob, [scope, file.path])
  })
}

async function authorized(scope: string, path: string, request: RequestFile, method: 'HEAD' | 'GET', signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(30000)
    const response = await request(path, { method, cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (response.status !== 200) throw new HttpError('', response.status)
    return response
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404, 410].includes(error.status)) {
      await transact(scope, 'readwrite', (index, store) => {
        store.delete([scope, path])
        index.files = index.files.filter(file => file.path !== path)
        index.generation++
      }).catch(() => {})
    }
    throw error
  }
}

export function checkAttachment(scope: string, path: string, request: RequestFile, signal?: AbortSignal) {
  return authorized(scope, path, request, 'HEAD', signal)
}

function matches(file: CachedFile, head: Response) {
  const length = head.headers.get('content-length')
  return (length === null || Number(length) === file.size) && head.headers.get('etag') === (file.etag ?? null)
}

export async function readAttachment(scope: string, path: string, request: RequestFile, signal?: AbortSignal) {
  const index = await transact(scope, 'readonly', index => index).catch(() => undefined)
  signal?.throwIfAborted()
  const hit = index?.files.find(file => file.path === path)
  if (hit) {
    const head = await checkAttachment(scope, path, request, signal)
    if (matches(hit, head)) {
      const read = await transact(scope, 'readwrite', (current, store) => {
        if (current.generation !== index?.generation || !current.files.some(file => file.path === path && matches(file, head))) return
        current.files = current.files.filter(file => file.path !== path)
        current.files.push(hit)
        return store.get([scope, path])
      }).catch(() => undefined)
      if (read?.result?.size === hit.size) return read.result as Blob
    }
  }
  const pending = downloads.get(request) ?? new Map<string, Promise<Download>>()
  downloads.set(request, pending)
  const key = JSON.stringify([scope, path])
  const prior = pending.get(key)
  if (prior) {
    // Share the bytes, but verify this caller's access even if the download started before revocation.
    const result = await prior.catch(error => {
      if (error?.name !== 'AbortError') throw error
    })
    signal?.throwIfAborted()
    if (result && matches(result.file, await checkAttachment(scope, path, request, signal))) return result.blob
  }
  async function download() {
    const response = await authorized(scope, path, request, 'GET', signal)
    const blob = await response.blob()
    const file = { path, size: blob.size, etag: response.headers.get('etag') }
    if (index && !signal?.aborted) await remember(scope, file, blob, index.generation).catch(() => {})
    return { blob, file }
  }
  const result = download()
  pending.set(key, result)
  try {
    return (await result).blob
  } finally {
    if (pending.get(key) === result) pending.delete(key)
  }
}
