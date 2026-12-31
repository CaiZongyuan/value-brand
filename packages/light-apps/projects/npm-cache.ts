export type Archive = { integrity: string; bytes: Uint8Array<ArrayBuffer> }

// Only public registry archives are shared. Project manifests and locks stay with the caller.
const storeName = 'archives'

async function transact<T>(
  mode: IDBTransactionMode, signal: AbortSignal, operation: (store: IDBObjectStore) => IDBRequest<T>,
) {
  signal.throwIfAborted()
  if (!globalThis.indexedDB) return
  let cancel: (() => void) | undefined
  const result = new Promise<T>((resolve, reject) => {
    const request = indexedDB.open('value-brand-npm', 1)
    let transaction: IDBTransaction | undefined
    cancel = () => {
      reject(signal.reason)
      transaction?.abort()
    }
    signal.addEventListener('abort', cancel, { once: true })
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onblocked = () => {
      // A blocked open is still queued and can succeed after this call has failed.
      request.onsuccess = () => request.result.close()
      reject(new Error('本机 npm 缓存正在被占用。'))
    }
    request.onsuccess = () => {
      const db = request.result
      try {
        signal.throwIfAborted()
        transaction = db.transaction(storeName, mode)
        const work = operation(transaction.objectStore(storeName))
        transaction.oncomplete = () => resolve(work.result)
        transaction.onabort = () => reject(transaction?.error)
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
  try {
    return await result
  } catch (cause) {
    signal.throwIfAborted()
    throw new Error('无法读写本机 npm 缓存，请检查存储权限与剩余空间。', { cause })
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel)
  }
}

export function readArchive(name: string, version: string, integrity: string | undefined, signal: AbortSignal) {
  return transact<Archive | undefined>('readonly', signal, store => {
    const key = integrity ? [name, version, integrity] : IDBKeyRange.bound([name, version], [name, version, []])
    return store.get(key)
  })
}

export function saveArchive(name: string, version: string, archive: Archive, signal: AbortSignal) {
  return transact('readwrite', signal, store => store.put(archive, [name, version, archive.integrity]))
}
