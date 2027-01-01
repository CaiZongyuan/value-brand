import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createAppSdk } from '../app-sdk/index.ts'
import {
  accountPartitionId,
  AppStoreError,
  createStoreTransport,
  MAX_BINARY_FILE_BYTES,
  personalPartitionId,
  WebAppDataStore,
} from './store.ts'

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function installInstrumentedIndexedDb(options: { withKeyCursor?: boolean } = {}) {
  const databases = new Map<string, Map<string, Map<string, unknown>>>()
  const getAllCalls: string[] = []
  const getCalls: Array<{ store: string; key: string }> = []
  const keyCursorCalls: Array<{ store: string; range: unknown }> = []
  const getAllKeysCalls: Array<{ store: string; range: unknown }> = []

  type MockRange = { lower: string; upper: string; lowerOpen: boolean; upperOpen: boolean }

  vi.stubGlobal('IDBKeyRange', {
    bound: (lower: string, upper: string, lowerOpen = false, upperOpen = false): MockRange => ({
      lower,
      upper,
      lowerOpen,
      upperOpen,
    }),
  })

  function inRange(key: string, range?: MockRange): boolean {
    if (!range) return true
    const geLower = range.lowerOpen ? key > range.lower : key >= range.lower
    const leUpper = range.upperOpen ? key < range.upper : key <= range.upper
    return geLower && leUpper
  }

  const open = vi.fn((name: string) => {
    let created = false
    let stores = databases.get(name)
    if (!stores) {
      stores = new Map()
      databases.set(name, stores)
      created = true
    }
    const dbStores = stores
    const db = {
      close: vi.fn(),
      objectStoreNames: { contains: (s: string) => dbStores.has(s) },
      createObjectStore(storeName: string) {
        if (!dbStores.has(storeName)) dbStores.set(storeName, new Map())
      },
      transaction(storeNames: string | string[], mode: string) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames]
        const stagedWrites: Array<() => void> = []
        let aborted = false
        let pendingReads = 0
        let completed = false

        const tx = {
          error: null as Error | null,
          oncomplete() {},
          onabort() {},
          onerror() {},
          abort() {
            aborted = true
          },
          objectStore(storeName: string) {
            if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`)
            const map = dbStores.get(storeName)!
            const makeReq = <T>(compute: () => T) => {
              const req = {
                result: undefined as unknown as T,
                error: null as Error | null,
                onsuccess() {},
                onerror() {},
              }
              pendingReads++
              queueMicrotask(() => {
                try {
                  req.result = structuredClone(compute())
                  req.onsuccess()
                } catch (err) {
                  req.error = err as Error
                  req.onerror()
                } finally {
                  pendingReads--
                  maybeFinish()
                }
              })
              return req
            }

            const baseStore = {
              get: (k: unknown) => {
                const key = String(k)
                getCalls.push({ store: storeName, key })
                return makeReq(() => map.get(key))
              },
              getAll: () => {
                getAllCalls.push(storeName)
                if (storeName === 'files') {
                  throw new Error('BUG: getAll("files") MUST NOT be called!')
                }
                return makeReq(() => Array.from(map.values()))
              },
              getAllKeys: (range?: MockRange) => {
                getAllKeysCalls.push({ store: storeName, range })
                return makeReq(() =>
                  Array.from(map.keys())
                    .sort()
                    .filter(k => inRange(k, range)),
                )
              },
              put(val: unknown, k: unknown) {
                if (mode !== 'readwrite') throw new Error('readonly')
                stagedWrites.push(() => map.set(String(k), structuredClone(val)))
              },
              delete(k: unknown) {
                if (mode !== 'readwrite') throw new Error('readonly')
                stagedWrites.push(() => map.delete(String(k)))
              },
            }

            if (!options.withKeyCursor) return baseStore

            return {
              ...baseStore,
              openKeyCursor(range?: MockRange) {
                keyCursorCalls.push({ store: storeName, range })
                const matchedKeys = Array.from(map.keys())
                  .sort()
                  .filter(k => inRange(k, range))
                let idx = 0
                const req = {
                  result: null as null | { key: string; continue: () => void },
                  error: null as Error | null,
                  onsuccess() {},
                  onerror() {},
                }
                pendingReads++
                const advance = () => {
                  queueMicrotask(() => {
                    if (idx < matchedKeys.length) {
                      const currentKey = matchedKeys[idx++]
                      req.result = {
                        key: currentKey,
                        continue: advance,
                      }
                      req.onsuccess()
                    } else {
                      req.result = null
                      req.onsuccess()
                      pendingReads--
                      maybeFinish()
                    }
                  })
                }
                advance()
                return req
              },
            }
          },
        }

        function maybeFinish() {
          if (completed || pendingReads > 0) return
          completed = true
          queueMicrotask(() => {
            if (aborted) tx.onabort()
            else {
              for (const fn of stagedWrites) fn()
              tx.oncomplete()
            }
          })
        }

        queueMicrotask(() => maybeFinish())
        return tx
      },
    }

    const request = {
      result: db,
      error: null,
      onupgradeneeded() {},
      onsuccess() {},
      onerror() {},
      onblocked() {},
    }
    queueMicrotask(() => {
      if (created) request.onupgradeneeded()
      request.onsuccess()
    })
    return request
  })

  vi.stubGlobal('indexedDB', { open })
  return { databases, getAllCalls, getCalls, keyCursorCalls, getAllKeysCalls }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('WebAppDataStore app.files O(1)/key-only listing & binary metadata', () => {
  test('files.list() uses key-only cursor/range scan and NEVER calls getAll("files") or loads file bodies', async () => {
    const idb = installInstrumentedIndexedDb({ withKeyCursor: true })
    const store = new WebAppDataStore({ backend: 'indexeddb', dbName: 'vb-files-cursor-test' })
    const p1 = accountPartitionId('https://fioly.test', 'srv', 'alice')
    const p2 = accountPartitionId('https://fioly.test', 'srv', 'bob')

    await store.files.write(p1, 'inst-a', 'notes/a.md', '# Note A ' + 'x'.repeat(4096))
    await store.files.write(p1, 'inst-a', 'notes/b.txt', 'Note B')
    await store.files.write(p1, 'inst-a', 'exports/report.csv', 'col1,col2\n1,2')
    await store.files.write(p1, 'inst-b', 'notes/other-inst.md', 'Other installation')
    await store.files.write(p2, 'inst-a', 'notes/bob-secret.md', 'Bob private body')

    idb.getCalls.length = 0
    idb.keyCursorCalls.length = 0

    expect(await store.files.list(p1, 'inst-a')).toEqual([
      'exports/report.csv',
      'notes/a.md',
      'notes/b.txt',
    ])
    expect(await store.files.list(p1, 'inst-a', 'notes/')).toEqual(['notes/a.md', 'notes/b.txt'])

    // Prove ZERO getAll("files") calls and ZERO body reads from 'files' store during list()!
    expect(idb.getAllCalls).not.toContain('files')
    expect(idb.getCalls.filter(c => c.store === 'files')).toEqual([])
    expect(idb.keyCursorCalls.filter(c => c.store === 'files').length).toBe(2)

    // stat() and listMeta() read metadata from 'meta' ONLY, never loading bodies from 'files'.
    idb.getCalls.length = 0
    const stat = await store.files.stat(p1, 'inst-a', 'exports/report.csv')
    expect(stat).toMatchObject({
      path: 'exports/report.csv',
      mime: 'text/csv; charset=utf-8',
      sizeBytes: Buffer.byteLength('col1,col2\n1,2', 'utf8'),
      digest: sha256Hex('col1,col2\n1,2'),
      kind: 'text',
    })
    const metas = await store.files.listMeta(p1, 'inst-a', 'notes/')
    expect(metas.map(m => m.path)).toEqual(['notes/a.md', 'notes/b.txt'])
    expect(idb.getCalls.filter(c => c.store === 'files')).toEqual([])

    // Partition wipe removes files & metadata without calling getAll("files")!
    await store.partitions.register({ partitionId: p1, ownership: 'account', accountId: 'alice' })
    await store.partitions.wipe(p1)
    expect(idb.getAllCalls).not.toContain('files')
    expect(await store.files.read(p2, 'inst-a', 'notes/bob-secret.md')).toBe('Bob private body')
  })

  test('falls back cleanly to getAllKeys(IDBKeyRange) when openKeyCursor is unavailable and handles legacy rows without meta', async () => {
    const idb = installInstrumentedIndexedDb({ withKeyCursor: false })
    const store = new WebAppDataStore({ backend: 'indexeddb', dbName: 'vb-files-getallkeys-test' })
    const part = personalPartitionId('dev-1')

    await store.files.write(part, 'inst-1', 'docs/readme.txt', 'hello legacy')
    // Simulate a legacy pre-upgrade IndexedDB row where only 'files' exists (no 'meta' entry).
    const metaStore = idb.databases.get('vb-files-getallkeys-test')!.get('meta')!
    metaStore.clear()

    expect(await store.files.list(part, 'inst-1')).toEqual(['docs/readme.txt'])
    expect(idb.getAllCalls).not.toContain('files')
    expect(idb.getAllKeysCalls.some(c => c.store === 'files')).toBe(true)

    const stat = await store.files.stat(part, 'inst-1', 'docs/readme.txt')
    expect(stat).toMatchObject({
      path: 'docs/readme.txt',
      mime: 'text/plain; charset=utf-8',
      sizeBytes: 12,
      digest: sha256Hex('hello legacy'),
      kind: 'text',
    })
  })

  test('supports bounded binary files, handle metadata registration, and 100% legacy app.files SDK compatibility', async () => {
    const store = new WebAppDataStore({ backend: 'memory' })
    const part = personalPartitionId('local')
    const transport = createStoreTransport({ store, partitionId: part, installationId: 'app-1' })
    const { app, fioly } = createAppSdk(transport, { appId: 'app-1', installationId: 'app-1' })

    // Legacy string API via SDK transport
    await app.files.write('notes/todo.md', '- ship 3C')
    expect(await fioly.files.read('notes/todo.md')).toBe('- ship 3C')
    expect(await app.files.list('notes/')).toEqual(['notes/todo.md'])
    const sdkStat = await transport.call('app.files.stat', 'notes/todo.md')
    expect(sdkStat).toMatchObject({
      path: 'notes/todo.md',
      mime: 'text/markdown; charset=utf-8',
      sizeBytes: 9,
      digest: sha256Hex('- ship 3C'),
      kind: 'text',
    })

    // Binary write & read
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const binMeta = await store.files.writeBinary(part, 'app-1', 'images/logo.png', pngBytes, {
      handleId: 'opfs:logo',
    })
    expect(binMeta).toMatchObject({
      path: 'images/logo.png',
      mime: 'image/png',
      sizeBytes: pngBytes.byteLength,
      digest: sha256Hex(pngBytes),
      kind: 'binary',
      handleId: 'opfs:logo',
    })
    // Legacy string read returns null for binary-only entries instead of mangling UTF-8.
    expect(await store.files.read(part, 'app-1', 'images/logo.png')).toBeNull()
    const readBack = await store.files.readBinary(part, 'app-1', 'images/logo.png')
    expect(readBack?.bytes).toEqual(pngBytes)
    expect(readBack?.meta.digest).toBe(binMeta.digest)

    // Register external/OPFS binary handle metadata without storing body bytes in IndexedDB.
    const pdfDigest = sha256Hex('fake-pdf-stream')
    const handleMeta = await store.files.registerHandleMeta(part, 'app-1', 'docs/contract.pdf', {
      mime: 'application/pdf',
      sizeBytes: 24 * 1024 * 1024,
      digest: pdfDigest,
      handleId: 'opfs:contract-1',
    })
    expect(handleMeta).toMatchObject({
      path: 'docs/contract.pdf',
      mime: 'application/pdf',
      sizeBytes: 24 * 1024 * 1024,
      digest: pdfDigest,
      kind: 'binary',
      handleId: 'opfs:contract-1',
    })
    expect(await store.files.list(part, 'app-1')).toEqual([
      'docs/contract.pdf',
      'images/logo.png',
      'notes/todo.md',
    ])

    // Enforce size cap & validation
    await expect(
      store.files.writeBinary(part, 'app-1', 'too-big.bin', new Uint8Array(1024), { maxBytes: 512 }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })
    await expect(
      store.files.registerHandleMeta(part, 'app-1', 'bad.pdf', {
        mime: 'application/pdf',
        sizeBytes: 100,
        digest: 'not-a-sha256',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_DATA' })
    await expect(
      store.files.write(part, 'app-1', '../escape.txt', 'nope'),
    ).rejects.toBeInstanceOf(AppStoreError)
    expect(MAX_BINARY_FILE_BYTES).toBe(8 * 1024 * 1024)

    await fioly.files.remove('notes/todo.md')
    expect(await store.files.stat(part, 'app-1', 'notes/todo.md')).toBeNull()
  })
})
