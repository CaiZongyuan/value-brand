import { afterEach, describe, expect, test, vi } from 'vitest'
import { createAppSdk, CURRENT_SDK_VERSION, type AppManifest } from '../app-sdk/index.ts'
import {
  accountPartitionId,
  AppLifecycleError,
  AppLifecycleManager,
  AppStoreError,
  clearHostReactRuntime,
  createReactPreambleScript,
  createStandaloneExportHtml,
  createStoreTransport,
  ephemeralPartitionId,
  fitsUtf8Limit,
  FrameRateLimiter,
  getHostReactRuntime,
  injectReactRuntimePreamble,
  LEGACY_PROJECTS_DB_NAME,
  LEGACY_PROJECTS_STORE_NAME,
  MAX_PAYLOAD_BYTES,
  migrateLegacyProject,
  needsHostReactRuntime,
  personalPartitionId,
  REACT_RUNTIME_VERSION,
  registerHostReactRuntime,
  StateLifecycleManager,
  WebAppDataStore,
} from './index.ts'

// Lightweight IndexedDB simulator supporting multiple named DBs and multi-store transactions.
function installMockIndexedDb() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>()

  function keyOf(key: unknown): string {
    return typeof key === 'string' ? key : JSON.stringify(key)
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
          abort() { aborted = true },
          objectStore(storeName: string) {
            if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`)
            const map = dbStores.get(storeName)!
            const makeReq = <T>(compute: () => T) => {
              const req = { result: undefined as unknown as T, error: null as Error | null, onsuccess() {}, onerror() {} }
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
            return {
              get: (k: unknown) => makeReq(() => map.get(keyOf(k))),
              getAll: () => makeReq(() => Array.from(map.values())),
              getAllKeys: () => makeReq(() => Array.from(map.keys())),
              put(val: unknown, k: unknown) {
                if (mode !== 'readwrite') throw new Error('readonly')
                stagedWrites.push(() => map.set(keyOf(k), structuredClone(val)))
              },
              delete(k: unknown) {
                if (mode !== 'readwrite') throw new Error('readonly')
                stagedWrites.push(() => map.delete(keyOf(k)))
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

    const request = { result: db, error: null, onupgradeneeded() {}, onsuccess() {}, onerror() {}, onblocked() {} }
    queueMicrotask(() => {
      if (created) request.onupgradeneeded()
      request.onsuccess()
    })
    return request
  })

  vi.stubGlobal('indexedDB', { open })
  return { databases, open }
}

afterEach(() => {
  clearHostReactRuntime()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AppLifecycleManager formal state machine', () => {
  test('enforces max 1 active + max 1 warm suspended, immediate bridge unsubscribe on suspend, 30s idle TTL, and memory pressure eviction', () => {
    vi.useFakeTimers()
    const memoryCleanup = vi.fn()
    const mgr = new AppLifecycleManager({ suspendedTtlMs: 30_000, startTimeoutMs: 10_000, onMemoryPressureEvict: memoryCleanup })

    const destroyA = vi.fn()
    const destroyB = vi.fn()
    const destroyC = vi.fn()
    const unsubA = vi.fn()
    const unsubB = vi.fn()

    mgr.install('app-a')
    mgr.install('app-b')
    mgr.install('app-c')

    const { sessionToken: tokenA } = mgr.start('app-a', { destroy: destroyA })
    mgr.activate('app-a', tokenA)
    expect(mgr.getState('app-a')).toBe('Active')
    expect(mgr.getActiveInstallationId()).toBe('app-a')

    // Register bridge subscription while active.
    mgr.registerSubscription('app-a', tokenA, unsubA)
    expect(mgr.getSubscriptionCount('app-a')).toBe(1)
    expect(() => mgr.assertRpcAllowed('app-a', tokenA)).not.toThrow()

    // Activating app-b MUST suspend app-a and IMMEDIATELY unsubscribe app-a's bridge subscriptions!
    const { sessionToken: tokenB } = mgr.start('app-b', { destroy: destroyB })
    mgr.activate('app-b', tokenB)
    expect(mgr.getState('app-b')).toBe('Active')
    expect(mgr.getState('app-a')).toBe('Suspended')
    expect(unsubA).toHaveBeenCalledOnce()
    expect(mgr.getSubscriptionCount('app-a')).toBe(0)
    expect(destroyA).not.toHaveBeenCalled() // Still warm in Suspended!

    // Suspended frame CANNOT issue bridge RPCs!
    expect(() => mgr.assertRpcAllowed('app-a', tokenA)).toThrow(AppLifecycleError)

    // Register subscription on app-b, then activate app-c:
    // app-b becomes Suspended (unsubB immediately called), AND app-a (older Suspended) is evicted to Dormant!
    mgr.registerSubscription('app-b', tokenB, unsubB)
    const { sessionToken: tokenC } = mgr.start('app-c', { destroy: destroyC })
    mgr.activate('app-c', tokenC)
    expect(mgr.getState('app-c')).toBe('Active')
    expect(mgr.getState('app-b')).toBe('Suspended')
    expect(mgr.getState('app-a')).toBe('Dormant')
    expect(unsubB).toHaveBeenCalledOnce()
    expect(destroyA).toHaveBeenCalledOnce()
    expect(mgr.isSessionValid('app-a', tokenA)).toBe(false)

    // Memory pressure immediately evicts app-b from Suspended -> Dormant without waiting 30s!
    const evicted = mgr.onMemoryPressure()
    expect(evicted).toEqual(['app-b'])
    expect(mgr.getState('app-b')).toBe('Dormant')
    expect(destroyB).toHaveBeenCalledOnce()
    expect(memoryCleanup).toHaveBeenCalledOnce()

    // Suspend app-c and verify 30s idle destroy timer!
    mgr.suspend('app-c')
    expect(mgr.getState('app-c')).toBe('Suspended')
    vi.advanceTimersByTime(29_999)
    expect(mgr.getState('app-c')).toBe('Suspended')
    expect(destroyC).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(mgr.getState('app-c')).toBe('Dormant')
    expect(destroyC).toHaveBeenCalledOnce()
    // Dead frame token permanently rejected!
    expect(() => mgr.assertRpcAllowed('app-c', tokenC)).toThrow(/invalidated/i)
  })

  test('supports resume cancelling 30s TTL, watchdog timeout Starting -> Failed -> Dormant, forceStop & Uninstall', () => {
    vi.useFakeTimers()
    const mgr = new AppLifecycleManager({ suspendedTtlMs: 30_000, startTimeoutMs: 5_000 })
    const destroySlow = vi.fn()
    const destroyLive = vi.fn()

    mgr.install('slow')
    const { sessionToken: slowToken } = mgr.start('slow', { destroy: destroySlow })
    vi.advanceTimersByTime(5_000)
    expect(mgr.getState('slow')).toBe('Failed')
    expect(destroySlow).toHaveBeenCalledOnce()
    expect(mgr.isSessionValid('slow', slowToken)).toBe(false)
    mgr.dormant('slow')
    expect(mgr.getState('slow')).toBe('Dormant')

    mgr.install('live')
    const { sessionToken: liveToken } = mgr.start('live', { destroy: destroyLive })
    mgr.activate('live', liveToken)
    mgr.suspend('live')
    vi.advanceTimersByTime(20_000)
    const resumed = mgr.resume('live')
    expect(resumed.sessionToken).toBe(liveToken)
    expect(mgr.getState('live')).toBe('Active')
    vi.advanceTimersByTime(20_000) // Old suspend timer was cancelled!
    expect(mgr.getState('live')).toBe('Active')
    expect(destroyLive).not.toHaveBeenCalled()

    // forceStop kills active frame immediately and invalidates session token!
    mgr.forceStop('live')
    expect(mgr.getState('live')).toBe('Dormant')
    expect(destroyLive).toHaveBeenCalledOnce()
    expect(() => mgr.assertRpcAllowed('live', liveToken)).toThrow(AppLifecycleError)

    // Uninstall is terminal.
    mgr.uninstall('live')
    expect(mgr.getState('live')).toBe('Uninstalled')
    expect(() => mgr.start('live')).toThrow(AppLifecycleError)
  })
})

describe('WebAppDataStore (vb-app-data), C12 State Lifecycle & Lazy Legacy Migration', () => {
  test('persists CRUD, arrays, atomic batches, outbox, releases & installations in IndexedDB vb-app-data', async () => {
    const { databases } = installMockIndexedDb()
    const store = new WebAppDataStore({ backend: 'indexeddb' })
    const part = accountPartitionId('https://example.test', 'inst1', 'alice')
    await store.partitions.register({ partitionId: part, ownership: 'account', accountId: 'alice' })

    const transport = createStoreTransport({ store, partitionId: part, installationId: 'ledger-1' })
    const { app, fioly } = createAppSdk(transport, { appId: 'ledger', installationId: 'ledger-1' })

    // Array body compatibility via fioly.db.put
    await fioly.db.put('trips', 'current', [{ id: 1, cents: 4250 }])
    expect(await fioly.db.get('trips', 'current')).toEqual([{ id: 1, cents: 4250 }])
    await expect(app.db.update('trips', 'current', { id: 2 })).rejects.toThrow(/non-object/i)
    await app.db.update('trips', 'current', [{ id: 1, cents: 4250 }, { id: 2, cents: 1500 }], { replace: true })
    expect(await fioly.db.get('trips', 'current')).toHaveLength(2)

    // Atomic batch rollback when 2nd op fails
    await app.db.insert('items', 'a', { count: 1 })
    await expect(
      app.db.batch([
        { op: 'update', collection: 'items', id: 'a', patch: { count: 99 } },
        { op: 'insert', collection: 'items', id: 'a', body: { duplicate: true } }, // fails!
      ]),
    ).rejects.toThrow(AppStoreError)
    expect((await app.db.get('items', 'a'))?.body).toEqual({ count: 1 }) // untouched!

    // Release & outbox persistence
    const manifest: AppManifest = {
      appId: 'ledger',
      releaseId: 'ledger@v1',
      version: 1,
      sdkVersion: CURRENT_SDK_VERSION,
      contentDigest: 'b'.repeat(64),
      title: 'Ledger',
      kind: 'web',
      entry: 'index.html',
    }
    await store.releases.put({
      releaseId: manifest.releaseId,
      appId: manifest.appId,
      version: 1,
      sdkVersion: 1,
      contentDigest: manifest.contentDigest,
      compiledHtml: '<!doctype html><main>Ledger</main>',
      manifest,
      createdAt: Date.now(),
    })
    expect((await store.releases.get('ledger@v1'))?.compiledHtml).toContain('Ledger')

    await store.outbox.enqueue({ partitionId: part, installationId: 'ledger-1', appId: 'ledger', op: 'put', payload: { ok: true } })
    expect(await store.outbox.list(part)).toHaveLength(1)
    expect(databases.has('vb-app-data')).toBe(true)
  })

  test('C12: 401 session_revoked stashes intact until same accountId re-auths; 401 account_deleted wipes permanently; Personal Mode stays strictly isolated', async () => {
    installMockIndexedDb()
    const store = new WebAppDataStore({ backend: 'indexeddb' })
    const c12 = new StateLifecycleManager(store)

    const alicePart = (await c12.registerAccountPartition('https://example.test', 'inst1', 'alice')).partitionId
    const bobPart = (await c12.registerAccountPartition('https://example.test', 'inst1', 'bob')).partitionId
    const personalPart = (await c12.registerPersonalPartition('device-1')).partitionId
    const cachePart = (await c12.registerEphemeralPartition('tmp')).partitionId

    await store.put(alicePart, 'app1', 'notes', 'n1', { text: 'Alice secret draft' })
    await store.files.write(alicePart, 'app1', 'memo.txt', 'Alice file')
    await store.outbox.enqueue({ partitionId: alicePart, installationId: 'app1', appId: 'app1', op: 'sync', payload: { v: 1 } })

    await store.put(bobPart, 'app1', 'notes', 'n1', { text: 'Bob note' })
    await store.put(personalPart, 'app1', 'notes', 'n1', { text: 'Personal Mode offline diary' })
    await store.put(cachePart, 'cache', 'tmp', 'k1', { ephemeral: true })

    // Personal Mode is strictly isolated from account partition.
    expect((await store.get(personalPart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Personal Mode offline diary' })
    expect((await store.get(alicePart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Alice secret draft' })

    // 1. 401 session_revoked for Alice -> stashes Alice intact, wipes ephemeral nobody cache, leaves Personal Mode & Bob active!
    const revoked = await c12.handleAuthError('alice', 401, 'session_revoked')
    expect(revoked).toEqual({ action: 'stashed', affectedPartitions: [alicePart] })
    await expect(store.get(alicePart, 'app1', 'notes', 'n1')).rejects.toMatchObject({ code: 'PARTITION_LOCKED' })
    await expect(store.get(cachePart, 'cache', 'tmp', 'k1')).rejects.toMatchObject({ code: 'PARTITION_WIPED' })
    expect((await store.get(personalPart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Personal Mode offline diary' })
    expect((await store.get(bobPart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Bob note' })

    // 2. Different account (Bob) signing in CANNOT unlock Alice's stashed partition!
    expect(await c12.onReauthenticate('bob')).toEqual([])
    await expect(store.get(alicePart, 'app1', 'notes', 'n1')).rejects.toMatchObject({ code: 'PARTITION_LOCKED' })

    // 3. Same accountId (Alice) re-authenticates -> restores Alice's records, files, and outbox 100% intact!
    expect(await c12.onReauthenticate('alice')).toEqual([alicePart])
    expect((await store.get(alicePart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Alice secret draft' })
    expect(await store.files.read(alicePart, 'app1', 'memo.txt')).toBe('Alice file')
    expect(await store.outbox.list(alicePart)).toHaveLength(1)

    // 4. 401 account_deleted for Alice -> wipes Alice PERMANENTLY, cannot be restored, Personal Mode & Bob untouched!
    const deleted = await c12.handleAuthError('alice', 401, 'account_deleted')
    expect(deleted).toEqual({ action: 'wiped', affectedPartitions: [alicePart] })
    await expect(store.get(alicePart, 'app1', 'notes', 'n1')).rejects.toMatchObject({ code: 'PARTITION_WIPED' })
    await expect(store.partitions.restore(alicePart)).rejects.toMatchObject({ code: 'PARTITION_WIPED' })
    expect(await c12.onReauthenticate('alice')).toEqual([])
    expect((await store.get(personalPart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Personal Mode offline diary' })
    expect((await store.get(bobPart, 'app1', 'notes', 'n1'))?.body).toEqual({ text: 'Bob note' })
  })

  test('lazily and idempotently migrates legacy vb-light-projects IndexedDB without mutating legacy rows (rollback-safe)', async () => {
    const { databases } = installMockIndexedDb()
    const scope = JSON.stringify(['https://example.test', 'inst1', 'alice'])
    const projectId = 'trip-ledger'

    // Seed legacy vb-light-projects IndexedDB directly.
    const legacyStore = new Map<string, unknown>()
    legacyStore.set(JSON.stringify([scope, 'record', projectId]), {
      id: projectId,
      revision: 4,
      updatedAt: 1700000000000,
      versions: [{ number: 2, createdAt: 1700000000000, project: { title: 'Trip Ledger', kind: 'react', entry: 'src/main.tsx' } }],
    })
    legacyStore.set(JSON.stringify([scope, 'data', projectId]), {
      generation: 4,
      value: {
        state: { currency: 'CNY', total: 4250 },
        tables: {
          trips: { current: [{ id: 1, note: 'Tea', cents: 4250 }] },
        },
        files: { 'receipts/day1.txt': 'Tea receipt' },
        functions: { summarize: { runs: 3 } },
      },
    })
    databases.set(LEGACY_PROJECTS_DB_NAME, new Map([[LEGACY_PROJECTS_STORE_NAME, legacyStore]]))

    const store = new WebAppDataStore({ backend: 'indexeddb' })
    const partitionId = accountPartitionId('https://example.test', 'inst1', 'alice')
    await store.partitions.register({ partitionId, ownership: 'account', accountId: 'alice' })

    // First lazy migration copies all state, array tables, files, functions, and installation.
    const first = await migrateLegacyProject({ scope, projectId, partitionId, store })
    expect(first).toEqual({
      migrated: true,
      alreadyMigrated: false,
      recordsMigrated: 2,
      filesMigrated: 1,
      functionsMigrated: 1,
    })
    expect((await store.get(partitionId, projectId, '__state', 'root'))?.body).toEqual({ currency: 'CNY', total: 4250 })
    expect((await store.get(partitionId, projectId, 'trips', 'current'))?.body).toEqual([{ id: 1, note: 'Tea', cents: 4250 }])
    expect(await store.files.read(partitionId, projectId, 'receipts/day1.txt')).toBe('Tea receipt')
    expect((await store.get(partitionId, projectId, '__functions', 'summarize'))?.body).toEqual({ runs: 3 })
    expect(await store.installations.get(partitionId, projectId)).toMatchObject({ appId: projectId, releaseId: 'trip-ledger@v2' })

    // Legacy vb-light-projects MUST remain 100% untouched for rollback safety!
    expect(legacyStore.size).toBe(2)

    // Mutate new store and re-run migration -> strictly idempotent, never overwrites newer writes!
    await store.put(partitionId, projectId, '__state', 'root', { currency: 'JPY', total: 9999 })
    const second = await migrateLegacyProject({ scope, projectId, partitionId, store })
    expect(second).toEqual({
      migrated: false,
      alreadyMigrated: true,
      recordsMigrated: 0,
      filesMigrated: 0,
      functionsMigrated: 0,
    })
    expect((await store.get(partitionId, projectId, '__state', 'root'))?.body).toEqual({ currency: 'JPY', total: 9999 })
  })
})

describe('Host React 19 preamble & FrameRateLimiter / UTF-8 limit', () => {
  test('injects frozen window.__VB_REACT__ preamble idempotently and supports standalone export fallback', () => {
    const fakeBundle = 'module.exports = { react: { v: 19 }, "react-dom/client": { createRoot: function(){} } };'
    registerHostReactRuntime(fakeBundle, REACT_RUNTIME_VERSION)
    expect(getHostReactRuntime()?.version).toBe(REACT_RUNTIME_VERSION)

    const externalized = `<!doctype html><html><head><meta name="vb-react-runtime" content="${REACT_RUNTIME_VERSION}"></head><body><script>window.__VB_REACT__.react</script></body></html>`
    expect(needsHostReactRuntime(externalized)).toBe(true)

    const injected = injectReactRuntimePreamble(externalized, fakeBundle, REACT_RUNTIME_VERSION)
    expect(injected).toContain('data-vb-react-runtime=')
    expect(injected).toContain('__VB_REACT__')
    // Idempotent second call
    expect(injectReactRuntimePreamble(injected, fakeBundle, REACT_RUNTIME_VERSION)).toBe(injected)

    // Standalone export inlines host React automatically
    const exported = createStandaloneExportHtml(externalized)
    expect(exported).toContain('data-vb-react-runtime=')

    // Preamble script escapes </script> safely
    const preamble = createReactPreambleScript('module.exports = { x: "</script><script>bad()" }')
    expect(preamble).not.toContain('</script>')
  })

  test('enforces token-bucket burst/refill limits and exact UTF-8 2 MiB boundary', () => {
    let clock = 1000
    const limiter = new FrameRateLimiter({ writesPerSecond: 60, readsPerSecond: 200, now: () => clock })

    // 60 writes succeed in burst, 61st is throttled!
    for (let i = 0; i < 60; i++) {
      expect(limiter.consume('db.put').allowed).toBe(true)
    }
    const throttled = limiter.consume('db.put')
    expect(throttled.allowed).toBe(false)
    expect(throttled.category).toBe('write')
    expect(throttled.retryAfterMs).toBeGreaterThan(0)

    // Reads have independent 200/s bucket!
    expect(limiter.consume('db.get').allowed).toBe(true)

    // After 500ms, 30 write tokens refill.
    clock += 500
    for (let i = 0; i < 30; i++) expect(limiter.consume('write').allowed).toBe(true)
    expect(limiter.consume('write').allowed).toBe(false)

    // Exact UTF-8 boundary check (3-byte CJK chars)
    const maxCjk = '字'.repeat(Math.floor(MAX_PAYLOAD_BYTES / 3))
    expect(fitsUtf8Limit(maxCjk, MAX_PAYLOAD_BYTES)).toBe(true)
    expect(fitsUtf8Limit(maxCjk + '字', MAX_PAYLOAD_BYTES)).toBe(false)
  })
})
