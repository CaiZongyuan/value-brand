import { HttpError, type createClient } from '../../packages/client-runtime'

export const cacheCapacity = 64 * 1024 * 1024
const maxEntries = 256
const storeName = 'attachments'
type Index = { generation: number; files: { path: string; size: number }[] }
type RequestFile = ReturnType<typeof createClient>['request']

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

function remember(scope: string, path: string, blob: Blob, generation: number) {
  return transact(scope, 'readwrite', (index, store) => {
    if (generation !== index.generation || !blob.size || blob.size > cacheCapacity) return
    index.files = index.files.filter(file => file.path !== path)
    index.files.push({ path, size: blob.size })
    let bytes = total(index)
    while (bytes > cacheCapacity || index.files.length > maxEntries) {
      const oldest = index.files.shift()!
      store.delete([scope, oldest.path])
      bytes -= oldest.size
    }
    store.put(blob, [scope, path])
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

export async function readAttachment(scope: string, path: string, request: RequestFile, signal?: AbortSignal) {
  const index = await transact(scope, 'readonly', index => index).catch(() => undefined)
  const hit = index?.files.find(file => file.path === path)
  if (hit) {
    const head = await checkAttachment(scope, path, request, signal)
    const length = head.headers.get('content-length')
    if (length === null || Number(length) === hit.size) {
      const read = await transact(scope, 'readwrite', (current, store) => {
        if (current.generation !== index?.generation || !current.files.some(file => file.path === path)) return
        current.files = current.files.filter(file => file.path !== path)
        current.files.push(hit)
        return store.get([scope, path])
      }).catch(() => undefined)
      if (read?.result?.size === hit.size) return read.result as Blob
    }
  }
  const response = await authorized(scope, path, request, 'GET', signal)
  const blob = await response.blob()
  if (index && !signal?.aborted) await remember(scope, path, blob, index.generation).catch(() => {})
  return blob
}
