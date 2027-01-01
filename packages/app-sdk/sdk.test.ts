import { webcrypto } from 'node:crypto'
import { beforeAll, describe, expect, test, vi } from 'vitest'
import {
  applyRecordUpdate,
  canLaunchManifest,
  computeContentDigest,
  createAppSdk,
  CURRENT_SDK_VERSION,
  extractAppIdentity,
  InvalidManifestError,
  LEGACY_LIST_MAX_BYTES,
  LEGACY_LIST_MAX_RECORDS,
  parseAppManifest,
  UnsupportedSdkVersionError,
  validateAppManifest,
  type AppManifest,
  type AppRecord,
  type AppSdkTransport,
  type DbBatchOp,
  type DbChangeEvent,
  type DbListOptions,
  type DbUpdateOptions,
} from './index.ts'

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    vi.stubGlobal('crypto', webcrypto)
  }
})

function validManifest(overrides: Partial<AppManifest> = {}): AppManifest {
  return {
    appId: 'app_travel_ledger',
    releaseId: 'rel_travel_ledger_v2',
    version: 2,
    sdkVersion: CURRENT_SDK_VERSION,
    reactRuntimeVersion: '19.3.1',
    contentDigest: 'a'.repeat(64),
    installationId: 'inst_device_01',
    spaceId: 'space_family_trip',
    draftId: 'draft_01',
    title: 'Travel Ledger',
    kind: 'react',
    entry: 'src/main.tsx',
    dataSchema: {
      trips: { description: 'Trip expense ledgers', allowNonObjectBody: true },
      notes: { fields: { title: { type: 'string', required: true } }, indexes: ['title'] },
    },
    permissions: ['storage', 'files', 'actions', 'plugin:device'],
    actions: {
      summarize: { file: 'functions/summarize.js', requiresApproval: true, timeoutMs: 200 },
    },
    mergeableFields: { notes: ['title', 'tags'] },
    abused: false,
    metadata: {
      name: 'Travel Ledger',
      description: 'Offline-first trip expense tracker',
      author: 'Fioly Studio',
      publisherId: 'pub_001',
      privacyPolicyUrl: 'https://fioly.example/privacy',
      reportAbuseChannel: 'abuse@fioly.example',
      ageRating: '4+',
      category: 'finance',
    },
    ...overrides,
  }
}

describe('AppManifest validation, 5-ID identity, Apple 4.7 & graceful sdkVersion degradation', () => {
  test('accepts complete 5-ID manifest and extracts AppIdentity & SHA-256 contentDigest', async () => {
    const html = '<!doctype html><html><body><h1>Hello</h1></body></html>'
    const digest = await computeContentDigest(html)
    expect(digest).toMatch(/^[a-f0-9]{64}$/)

    const manifest = parseAppManifest(validManifest({ contentDigest: digest }))
    expect(manifest.appId).toBe('app_travel_ledger')
    expect(manifest.contentDigest).toBe(digest)
    expect(canLaunchManifest(manifest)).toEqual({ allowed: true })

    const identity = extractAppIdentity(manifest)
    expect(identity).toEqual({
      appId: 'app_travel_ledger',
      releaseId: 'rel_travel_ledger_v2',
      installationId: 'inst_device_01',
      spaceId: 'space_family_trip',
      draftId: 'draft_01',
    })
  })

  test('rejects unknown higher sdkVersion cleanly with graceful degradation even with future unknown fields', () => {
    const futureManifest = {
      ...validManifest({ sdkVersion: CURRENT_SDK_VERSION + 2 }),
      futureCapabilityMatrix: { webgpu: true },
    }
    const result = validateAppManifest(futureManifest)
    expect(result.ok).toBe(false)
    if (result.ok || result.code !== 'UNSUPPORTED_SDK_VERSION') {
      throw new Error('Expected UNSUPPORTED_SDK_VERSION')
    }
    expect(result.degraded).toBe(true)
    expect(result.fallbackMode).toBe('upgrade-required')
    expect(result.requiredSdkVersion).toBe(CURRENT_SDK_VERSION + 2)
    expect(result.supportedSdkVersion).toBe(CURRENT_SDK_VERSION)
    expect(result.partialManifest.appId).toBe('app_travel_ledger')
    expect(result.partialManifest.title).toBe('Travel Ledger')

    expect(() => parseAppManifest(futureManifest)).toThrow(UnsupportedSdkVersionError)
  })

  test('enforces Apple 4.7 abuse kill-switch and blocks tampered/polluted manifests', () => {
    const abused = parseAppManifest(validManifest({ abused: true }))
    expect(canLaunchManifest(abused)).toMatchObject({ allowed: false, reason: 'abused' })

    const suspended = parseAppManifest(
      validManifest({ abuseInfo: { flagged: false, status: 'suspended', reason: 'Policy violation' } }),
    )
    expect(canLaunchManifest(suspended)).toMatchObject({
      allowed: false,
      reason: 'abused',
      detail: 'Policy violation',
    })

    const polluted = JSON.parse(`{"__proto__":{"polluted":true},"sdkVersion":1}`)
    expect(() => parseAppManifest(polluted)).toThrow(InvalidManifestError)
    expect(() => parseAppManifest(validManifest({ contentDigest: 'not-a-sha256' }))).toThrow(InvalidManifestError)
    expect(() => parseAppManifest(validManifest({ entry: '../escape.html' }))).toThrow(InvalidManifestError)
    expect(() => parseAppManifest(validManifest({ version: 0 }))).toThrow(InvalidManifestError)
    expect(() =>
      parseAppManifest(validManifest({ metadata: { privacyPolicyUrl: 'javascript:alert(1)' } })),
    ).toThrow(InvalidManifestError)
  })
})

function createInMemoryTransport() {
  const collections = new Map<string, Map<string, AppRecord>>()
  const files = new Map<string, string>()
  const listeners = new Map<string, Set<(event: DbChangeEvent) => void>>()
  const actionSpy = vi.fn(async (name: string, input: unknown) => ({ action: name, echo: input }))
  const pluginSpy = vi.fn(async (name: string, input: unknown) => ({ plugin: name, echo: input }))
  let seq = 0

  function emit(collection: string, recordId: string, kind: DbChangeEvent['kind'], version: number, body?: unknown) {
    const event: DbChangeEvent = { seq: ++seq, collection, recordId, kind, version, timestamp: Date.now(), body }
    for (const listener of listeners.get(collection) ?? []) listener(event)
  }

  function ensureCollection(name: string) {
    let map = collections.get(name)
    if (!map) {
      map = new Map()
      collections.set(name, map)
    }
    return map
  }

  const transport: AppSdkTransport = {
    async call<T = unknown>(op: string, ...args: unknown[]): Promise<T> {
      switch (op) {
        case 'app.db.get': {
          const rec = collections.get(args[0] as string)?.get(args[1] as string) ?? null
          return (rec ? structuredClone(rec) : null) as T
        }
        case 'app.db.list': {
          const col = args[0] as string
          const opts = (args[1] as DbListOptions | undefined) ?? {}
          const limit = opts.limit ?? 100
          const all = Array.from(collections.get(col)?.values() ?? [])
            .filter(r => !opts.prefix || r.id.startsWith(opts.prefix))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          let start = 0
          if (opts.cursor !== undefined) {
            start = all.findIndex(r => r.id > opts.cursor!)
            if (start === -1) return { items: [], nextCursor: null, truncated: false } as T
          }
          const slice = all.slice(start, start + limit).map(r => structuredClone(r))
          const hasMore = start + slice.length < all.length
          return { items: slice, nextCursor: hasMore ? slice[slice.length - 1].id : null, truncated: hasMore } as T
        }
        case 'app.db.insert': {
          const col = args[0] as string
          const id = args.length >= 3 ? (args[1] as string) : `auto_${++seq}`
          const body = structuredClone(args.length >= 3 ? args[2] : args[1])
          const map = ensureCollection(col)
          if (map.has(id)) throw new Error('Already exists')
          const now = Date.now()
          const rec: AppRecord = { id, collection: col, body, version: 1, createdAt: now, updatedAt: now }
          map.set(id, rec)
          emit(col, id, 'insert', 1, body)
          return structuredClone(rec) as T
        }
        case 'app.db.put': {
          const col = args[0] as string
          const id = args[1] as string
          const body = structuredClone(args[2])
          const map = ensureCollection(col)
          const prev = map.get(id)
          const now = Date.now()
          const rec: AppRecord = {
            id,
            collection: col,
            body,
            version: (prev?.version ?? 0) + 1,
            createdAt: prev?.createdAt ?? now,
            updatedAt: now,
          }
          map.set(id, rec)
          emit(col, id, prev ? 'update' : 'insert', rec.version, body)
          return structuredClone(rec) as T
        }
        case 'app.db.update': {
          const col = args[0] as string
          const id = args[1] as string
          const patch = args[2]
          const opts = args[3] as DbUpdateOptions | undefined
          const map = ensureCollection(col)
          const prev = map.get(id)
          if (!prev) throw new Error('Not found')
          const nextBody = structuredClone(applyRecordUpdate(prev.body, patch, opts))
          const rec: AppRecord = { ...prev, body: nextBody, version: prev.version + 1, updatedAt: Date.now() }
          map.set(id, rec)
          emit(col, id, 'update', rec.version, nextBody)
          return structuredClone(rec) as T
        }
        case 'app.db.delete': {
          const col = args[0] as string
          const id = args[1] as string
          const map = collections.get(col)
          const prev = map?.get(id)
          if (!prev || !map) return false as T
          map.delete(id)
          emit(col, id, 'delete', prev.version + 1)
          return true as T
        }
        case 'app.db.batch': {
          const ops = args[0] as DbBatchOp[]
          const results: Array<AppRecord | boolean> = []
          for (const item of ops) {
            if (item.op === 'insert') results.push(await transport.call<AppRecord>('app.db.insert', item.collection, item.id ?? `b_${++seq}`, item.body))
            else if (item.op === 'put') results.push(await transport.call<AppRecord>('app.db.put', item.collection, item.id, item.body))
            else if (item.op === 'update') results.push(await transport.call<AppRecord>('app.db.update', item.collection, item.id, item.patch, { replace: item.replace }))
            else if (item.op === 'delete') results.push(await transport.call<boolean>('app.db.delete', item.collection, item.id))
          }
          return { results } as T
        }
        case 'app.files.list': {
          const prefix = args[0] as string | undefined
          return Array.from(files.keys()).filter(p => !prefix || p.startsWith(prefix)).sort() as T
        }
        case 'app.files.read':
          return (files.get(args[0] as string) ?? null) as T
        case 'app.files.write':
          files.set(args[0] as string, args[1] as string)
          return undefined as T
        case 'app.files.remove':
          files.delete(args[0] as string)
          return undefined as T
        case 'app.action.invoke':
          return (await actionSpy(args[0] as string, args[1])) as T
        case 'app.plugin.invoke':
          return (await pluginSpy(args[0] as string, args[1])) as T
        default:
          throw new Error(`Unknown op ${op}`)
      }
    },
    subscribe(collection: string, listener: (event: DbChangeEvent) => void) {
      let set = listeners.get(collection)
      if (!set) {
        set = new Set()
        listeners.set(collection, set)
      }
      set.add(listener)
      return () => { set!.delete(listener) }
    },
  }
  return { transport, actionSpy, pluginSpy }
}

describe('Unified window.app SDK + 100% backwards-compatible window.fioly shim', () => {
  test('supports all app.* and fioly.* APIs including subscriptions, files, actions, plugins & fioly.app', async () => {
    const { transport, actionSpy, pluginSpy } = createInMemoryTransport()
    const { app, fioly } = createAppSdk(transport, {
      appId: 'app_1',
      releaseId: 'rel_1',
      version: 3,
      installationId: 'inst_1',
      spaceId: 'space_1',
      theme: 'dark',
      preview: false,
    })

    expect(Object.isFrozen(app)).toBe(true)
    expect(Object.isFrozen(app.info)).toBe(true)
    expect(Object.isFrozen(fioly)).toBe(true)
    expect(fioly.app).toBe(app)
    expect(fioly.theme).toBe('dark')
    expect(fioly.preview).toBe(false)
    expect(app.info).toMatchObject({ appId: 'app_1', releaseId: 'rel_1', version: 3, sdkVersion: 1, spaceId: 'space_1' })

    // fioly.state.{get,set}
    expect(await fioly.state.get()).toEqual({})
    await fioly.state.set({ streak: 7, active: true })
    expect(await fioly.state.get()).toEqual({ streak: 7, active: true })

    // app.db.{insert,get,update,list,batch,delete,subscribe}
    const events: DbChangeEvent[] = []
    const unsubscribe = app.db.subscribe('tasks', evt => events.push(evt))

    const inserted = await app.db.insert('tasks', 't1', { title: 'Pack bags', done: false })
    expect(inserted).toMatchObject({ id: 't1', collection: 'tasks', body: { title: 'Pack bags', done: false }, version: 1 })

    const updated = await app.db.update('tasks', 't1', { done: true })
    expect(updated).toMatchObject({ id: 't1', body: { title: 'Pack bags', done: true }, version: 2 })

    const auto = await app.db.insert('tasks', { title: 'Buy tickets', done: false })
    expect(auto.id).toBeTruthy()

    await app.db.batch([
      { op: 'insert', collection: 'tasks', id: 't2', body: { title: 'Check weather', done: false } },
      { op: 'update', collection: 'tasks', id: 't2', patch: { done: true } },
    ])
    expect((await app.db.get('tasks', 't2'))?.body).toEqual({ title: 'Check weather', done: true })

    const listed = await app.db.list('tasks')
    expect(listed.items).toHaveLength(3)
    expect(events.map(e => `${e.kind}:${e.recordId}`)).toEqual(['insert:t1', 'update:t1', `insert:${auto.id}`, 'insert:t2', 'update:t2'])

    unsubscribe()
    expect(await app.db.delete('tasks', 't2')).toBe(true)
    expect(events).toHaveLength(5) // no events after unsubscribe

    // fioly.db.{put,get,remove,delete,list}
    await fioly.db.put('legacy', 'k1', { v: 1 })
    await fioly.db.put('legacy', 'k2', 42)
    expect(await fioly.db.get('legacy', 'k1')).toEqual({ v: 1 })
    expect(await fioly.db.list('legacy')).toEqual([{ key: 'k1', value: { v: 1 } }, { key: 'k2', value: 42 }])
    await fioly.db.remove('legacy', 'k1')
    expect(await fioly.db.get('legacy', 'k1')).toBeNull()
    await fioly.db.delete('legacy', 'k2')
    expect(await fioly.db.list('legacy')).toEqual([])

    // app.files.* and fioly.files.*
    await app.files.write('notes/day1.txt', 'Kyoto arrival')
    expect(await fioly.files.read('notes/day1.txt')).toBe('Kyoto arrival')
    expect(await fioly.files.list()).toEqual(['notes/day1.txt'])
    expect(await app.files.list('notes/')).toEqual(['notes/day1.txt'])
    await fioly.files.remove('notes/day1.txt')
    expect(await app.files.read('notes/day1.txt')).toBeNull()

    // app.action.invoke, fioly.server, fioly.plugin
    expect(await app.action.invoke('calc', { n: 5 })).toEqual({ action: 'calc', echo: { n: 5 } })
    expect(await fioly.server('calc', { n: 9 })).toEqual({ action: 'calc', echo: { n: 9 } })
    expect(await fioly.plugin('device', 'battery')).toEqual({ plugin: 'device', echo: 'battery' })
    expect(actionSpy).toHaveBeenCalledTimes(2)
    expect(pluginSpy).toHaveBeenCalledOnce()
  })

  test('CRITICAL COMPAT: accepts array bodies in fioly.db.put and rejects non-object partial update unless { replace: true }', async () => {
    const { transport } = createInMemoryTransport()
    const { app, fioly } = createAppSdk(transport)

    const expenses = [
      { id: 1, note: 'Riverside tea', cents: 4250 },
      { id: 2, note: 'Scenic railway', cents: 6800 },
    ]
    await fioly.db.put('trips', 'current', expenses)
    expect(await fioly.db.get('trips', 'current')).toEqual(expenses)
    expect((await app.db.get('trips', 'current'))?.body).toEqual(expenses)

    // Partial merge on non-object array body MUST fail cleanly!
    await expect(app.db.update('trips', 'current', { note: 'invalid merge' })).rejects.toThrow(/non-object/i)
    // Partial merge with non-object patch without { replace: true } MUST fail cleanly!
    await expect(app.db.update('trips', 'current', [...expenses, { id: 3, note: 'Coffee', cents: 500 }])).rejects.toThrow(
      /replace: true/i,
    )
    // Explicit { replace: true } succeeds cleanly!
    const nextExpenses = [...expenses, { id: 3, note: 'Coffee', cents: 500 }]
    const replaced = await app.db.update('trips', 'current', nextExpenses, { replace: true })
    expect(replaced.body).toEqual(nextExpenses)
    expect(await fioly.db.get('trips', 'current')).toEqual(nextExpenses)
  })

  test('fioly.db.list paginates cleanly across multiple pages without truncating small legacy tables, and enforces 500-record / 2 MiB caps', async () => {
    const { transport } = createInMemoryTransport()
    // Use small pageSize=50 to verify cursor pagination loops across pages!
    const { fioly } = createAppSdk(transport, {}, { legacyListPageSize: 50 })

    // 1. Small legacy table of 175 records (> 3 pages of 50) MUST return all 175 records with zero truncation!
    for (let i = 0; i < 175; i++) {
      await fioly.db.put('small_legacy', `item_${String(i).padStart(4, '0')}`, { index: i })
    }
    const allSmall = await fioly.db.list('small_legacy')
    expect(allSmall).toHaveLength(175)
    expect(allSmall[0]).toEqual({ key: 'item_0000', value: { index: 0 } })
    expect(allSmall[174]).toEqual({ key: 'item_0174', value: { index: 174 } })

    // 2. Large table of 560 records safely caps at 500 records!
    for (let i = 0; i < 560; i++) {
      await fioly.db.put('large_table', `row_${String(i).padStart(4, '0')}`, i)
    }
    const cappedCount = await fioly.db.list('large_table')
    expect(cappedCount).toHaveLength(LEGACY_LIST_MAX_RECORDS)

    // 3. Oversized payload table safely caps within 2 MiB UTF-8!
    const chunk = 'x'.repeat(250 * 1024)
    for (let i = 0; i < 12; i++) {
      await fioly.db.put('huge_table', `blob_${String(i).padStart(2, '0')}`, chunk)
    }
    const cappedBytes = await fioly.db.list('huge_table')
    expect(cappedBytes.length).toBeGreaterThan(0)
    expect(cappedBytes.length).toBeLessThan(12)
    expect(new TextEncoder().encode(JSON.stringify(cappedBytes)).byteLength).toBeLessThanOrEqual(LEGACY_LIST_MAX_BYTES)
  })
})
