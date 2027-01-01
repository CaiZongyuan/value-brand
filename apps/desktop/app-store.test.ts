import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const {
  AppDataStore,
  PERSONAL_PARTITION,
  installAppHostBridge,
  partitionKeyForAccount,
  sha256Hex,
} = require('./app-store.cjs')
const { buildProject, REACT_GLOBAL } = require('./native-builder.cjs')

const tempDirs: string[] = []
function makeTempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'fioly-app-store-'))
  tempDirs.push(dir)
  return join(dir, 'fioly-apps.db')
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AppDataStore (Electron SQLite)', () => {
  it('configures WAL + NORMAL + foreign_keys=ON + busy_timeout=5000 and persists across reopen', () => {
    const dbPath = makeTempDb()
    const store = new AppDataStore(dbPath)
    try {
      const pragmas = store.getPragmas()
      expect(pragmas.journalMode).toBe('wal')
      expect(pragmas.synchronous).toBe(1) // NORMAL
      expect(pragmas.foreignKeys).toBe(1) // ON
      expect(pragmas.busyTimeout).toBe(5000)

      const release = store.putRelease({
        releaseId: 'rel-1',
        appId: 'app-notes',
        version: 1,
        html: '<!doctype html><p>Notes v1</p>',
      })
      expect(release.created).toBe(true)
      expect(release.sha256).toBe(sha256Hex('<!doctype html><p>Notes v1</p>'))

      // Re-putting identical immutable release is idempotent; mutating content throws conflict.
      expect(
        store.putRelease({
          releaseId: 'rel-1',
          appId: 'app-notes',
          version: 1,
          html: '<!doctype html><p>Notes v1</p>',
        }).created,
      ).toBe(false)
      expect(() =>
        store.putRelease({
          releaseId: 'rel-1',
          appId: 'app-notes',
          version: 1,
          html: '<!doctype html><p>Tampered</p>',
        }),
      ).toThrow(/Immutable release/)

      store.putInstallation({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-1',
        appId: 'app-notes',
        title: 'Notes',
        releaseId: 'rel-1',
      })
      const put = store.putRecord({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-1',
        collection: 'items',
        recordKey: 'k1',
        valueJson: { title: 'Buy tea' },
        expectedRevision: 0,
      })
      expect(put.revision).toBe(1)
    } finally {
      store.close()
    }

    const reopened = new AppDataStore(dbPath)
    try {
      expect(reopened.getRelease('rel-1')?.html).toBe('<!doctype html><p>Notes v1</p>')
      const rec = reopened.getRecord(PERSONAL_PARTITION, 'inst-1', 'items', 'k1')
      expect(rec).toMatchObject({ revision: 1, valueJson: '{"title":"Buy tea"}', deleted: false })
    } finally {
      reopened.close()
    }
  })

  it('enforces CAS optimistic concurrency, tombstone revision preservation, and atomic batch rollback', () => {
    const store = new AppDataStore(makeTempDb())
    try {
      store.putInstallation({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-cas',
        appId: 'app-cas',
        title: 'CAS Demo',
      })
      const v1 = store.putRecord({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-cas',
        collection: 'tasks',
        recordKey: 't1',
        valueJson: { done: false },
        expectedRevision: 0,
      })
      expect(v1.revision).toBe(1)

      // Duplicate insert expecting revision 0 fails with CONFLICT.
      expect(() =>
        store.putRecord({
          partitionKey: PERSONAL_PARTITION,
          installationId: 'inst-cas',
          collection: 'tasks',
          recordKey: 't1',
          valueJson: { done: true },
          expectedRevision: 0,
        }),
      ).toThrow(/already exists/)

      // Correct CAS update advances to revision 2.
      const v2 = store.putRecord({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-cas',
        collection: 'tasks',
        recordKey: 't1',
        valueJson: { done: true },
        expectedRevision: 1,
      })
      expect(v2.revision).toBe(2)

      // Stale CAS update with revision 1 fails.
      expect(() =>
        store.putRecord({
          partitionKey: PERSONAL_PARTITION,
          installationId: 'inst-cas',
          collection: 'tasks',
          recordKey: 't1',
          valueJson: { done: false },
          expectedRevision: 1,
        }),
      ).toThrow(/revision conflict/)

      // Tombstone delete advances revision to 3 and blocks stale resurrection.
      const v3 = store.deleteRecord({
        partitionKey: PERSONAL_PARTITION,
        installationId: 'inst-cas',
        collection: 'tasks',
        recordKey: 't1',
        expectedRevision: 2,
      })
      expect(v3.revision).toBe(3)
      expect(v3.deleted).toBe(true)
      expect(store.getRecord(PERSONAL_PARTITION, 'inst-cas', 'tasks', 't1')).toBeNull()
      expect(
        store.getRecord(PERSONAL_PARTITION, 'inst-cas', 'tasks', 't1', { includeDeleted: true })?.revision,
      ).toBe(3)

      expect(() =>
        store.putRecord({
          partitionKey: PERSONAL_PARTITION,
          installationId: 'inst-cas',
          collection: 'tasks',
          recordKey: 't1',
          valueJson: { revived: true },
          expectedRevision: 0,
        }),
      ).toThrow(/already exists/)

      // Atomic batch rolls back entirely if second op hits CAS conflict.
      expect(() =>
        store.batchWrite({
          partitionKey: PERSONAL_PARTITION,
          installationId: 'inst-cas',
          ops: [
            { op: 'put', collection: 'tasks', recordKey: 't2', valueJson: { ok: 1 }, expectedRevision: 0 },
            { op: 'put', collection: 'tasks', recordKey: 't1', valueJson: { bad: 1 }, expectedRevision: 2 },
          ],
        }),
      ).toThrow(/revision conflict/)
      expect(store.getRecord(PERSONAL_PARTITION, 'inst-cas', 'tasks', 't2')).toBeNull()
    } finally {
      store.close()
    }
  })

  it('tracks change log and durable outbox with idempotent clientOpId deduplication', () => {
    const store = new AppDataStore(makeTempDb())
    const account = partitionKeyForAccount('https://fioly.test', 'inst-a', 'alice')
    try {
      store.putInstallation({
        partitionKey: account,
        installationId: 'app-1',
        appId: 'budget',
        title: 'Budget',
      })
      const first = store.putRecord({
        partitionKey: account,
        installationId: 'app-1',
        collection: 'entries',
        recordKey: 'e1',
        valueJson: { amount: 42 },
        expectedRevision: 0,
        enqueueOutbox: true,
        clientOpId: 'op-100',
      })
      expect(first.outboxId).toBeGreaterThan(0)

      // Idempotent enqueue with same clientOpId returns same outbox_id without duplicating.
      const dup = store.enqueueOutbox({
        partitionKey: account,
        installationId: 'app-1',
        clientOpId: 'op-100',
        collection: 'entries',
        recordKey: 'e1',
        op: 'put',
        baseRevision: 0,
        payloadJson: { amount: 42 },
      })
      expect(dup.outboxId).toBe(first.outboxId)

      const second = store.putRecord({
        partitionKey: account,
        installationId: 'app-1',
        collection: 'entries',
        recordKey: 'e2',
        valueJson: { amount: 99 },
        expectedRevision: 0,
        enqueueOutbox: true,
        clientOpId: 'op-101',
      })

      const changes = store.listChanges(account) as Array<{ seq: number; recordKey: string }>
      expect(changes).toHaveLength(2)
      expect(changes.map(c => c.recordKey)).toEqual(['e1', 'e2'])
      expect(store.listChanges(account, { afterSeq: changes[0].seq })).toHaveLength(1)

      const pending = store.peekOutbox(account) as Array<{ clientOpId: string; outboxId: number }>
      expect(pending.map(item => item.clientOpId)).toEqual(['op-100', 'op-101'])

      store.failOutbox(account, first.outboxId, 'network timeout')
      const pendingOnly = store.peekOutbox(account, { includeFailed: false }) as Array<{ clientOpId: string }>
      expect(pendingOnly.map(i => i.clientOpId)).toEqual(['op-101'])
      expect(store.peekOutbox(account)[0]).toMatchObject({
        outboxId: first.outboxId,
        status: 'failed',
        attempts: 1,
        lastError: 'network timeout',
      })

      expect(store.ackOutbox(account, [first.outboxId, second.outboxId])).toEqual({ acked: 2 })
      expect(store.peekOutbox(account)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('strictly isolates partitions and enforces C12 401 revoked (stash) vs 401 deleted (wipe)', () => {
    const store = new AppDataStore(makeTempDb())
    const alice = partitionKeyForAccount('https://fioly.test', 'srv-1', 'alice')
    const bob = partitionKeyForAccount('https://fioly.test', 'srv-1', 'bob')
    try {
      store.putRelease({ releaseId: 'rel-shared', appId: 'a', version: 1, html: '<p>shared</p>' })
      store.putRelease({ releaseId: 'rel-alice-only', appId: 'b', version: 1, html: '<p>alice-only</p>' })

      for (const [part, rel] of [
        [PERSONAL_PARTITION, 'rel-shared'],
        [alice, 'rel-alice-only'],
        [bob, 'rel-shared'],
      ] as const) {
        store.putInstallation({
          partitionKey: part,
          installationId: 'same-id',
          appId: 'tracker',
          title: `App in ${part}`,
          releaseId: rel,
        })
        store.putRecord({
          partitionKey: part,
          installationId: 'same-id',
          collection: 'state',
          recordKey: 'secret',
          valueJson: { owner: part },
          enqueueOutbox: true,
          clientOpId: `op-${part}`,
        })
      }

      // Partition isolation: each partition only sees its own record.
      expect(store.getRecord(PERSONAL_PARTITION, 'same-id', 'state', 'secret')?.valueJson).toBe(
        JSON.stringify({ owner: PERSONAL_PARTITION }),
      )
      expect(store.getRecord(alice, 'same-id', 'state', 'secret')?.valueJson).toBe(
        JSON.stringify({ owner: alice }),
      )
      expect(store.getRecord(bob, 'same-id', 'state', 'secret')?.valueJson).toBe(
        JSON.stringify({ owner: bob }),
      )

      // C12: 401 revoked -> stashRevoked locks alice while preserving all local records & outbox.
      const stashed = store.stashRevoked(alice, '401_revoked')
      expect(stashed.partition.state).toBe('stashed')
      expect(stashed.partition.revokedReason).toBe('401_revoked')
      expect(stashed.preserved).toEqual({ installations: 1, records: 1, outbox: 1 })

      // Locked partition rejects reads, writes, outbox and change queries.
      expect(() => store.getRecord(alice, 'same-id', 'state', 'secret')).toThrow(/stashed/)
      expect(() =>
        store.putRecord({
          partitionKey: alice,
          installationId: 'same-id',
          collection: 'state',
          recordKey: 'new',
          valueJson: { blocked: true },
        }),
      ).toThrow(/stashed/)
      expect(() => store.peekOutbox(alice)).toThrow(/stashed/)

      // Personal and Bob partitions remain completely unaffected.
      expect(store.getRecord(PERSONAL_PARTITION, 'same-id', 'state', 'secret')).not.toBeNull()
      expect(store.getRecord(bob, 'same-id', 'state', 'secret')).not.toBeNull()

      // Re-authenticating Alice restores her stashed partition with zero data loss.
      const restored = store.restorePartition(alice)
      expect(restored.state).toBe('active')
      expect(store.getRecord(alice, 'same-id', 'state', 'secret')?.valueJson).toBe(
        JSON.stringify({ owner: alice }),
      )
      expect(store.peekOutbox(alice)).toHaveLength(1)

      // C12: 401 deleted -> wipeDeleted permanently purges Alice and her unreferenced release.
      const wiped = store.wipeDeleted(alice)
      expect(wiped).toMatchObject({
        wiped: true,
        partitionKey: alice,
        deletedInstallations: 1,
        deletedRecords: 1,
        deletedOutbox: 1,
        prunedReleases: 1,
      })
      expect(store.getPartition(alice)).toBeNull()
      expect(store.listInstallations(alice)).toEqual([])
      expect(store.getRelease('rel-alice-only')).toBeNull()

      // Shared release still referenced by personal & bob stays intact; personal & bob data untouched.
      expect(store.getRelease('rel-shared')?.html).toBe('<p>shared</p>')
      expect(store.getRecord(PERSONAL_PARTITION, 'same-id', 'state', 'secret')).not.toBeNull()
      expect(store.getRecord(bob, 'same-id', 'state', 'secret')).not.toBeNull()
    } finally {
      store.close()
    }
  })

  it('gates IPC handlers behind trusted(event) and never exposes APIs to subframes in preload.cjs', async () => {
    const dbPath = makeTempDb()
    const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()
    const appEmitter = new EventEmitter()
    let isTrusted = false
    const bridge = installAppHostBridge(
      () => isTrusted,
      {
        app: Object.assign(appEmitter, { getPath: () => tmpdir() }),
        ipcMain: { handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => handlers.set(channel, fn) },
      },
      { dbPath },
    )

    try {
      expect(() => handlers.get('app-data:list-installations')!({}, { partitionKey: PERSONAL_PARTITION })).toThrow(
        '拒绝未授权',
      )
      expect(() => handlers.get('app-builder:build')!({}, {})).toThrow('拒绝未授权')

      isTrusted = true
      handlers.get('app-data:put-installation')!(
        {},
        { partitionKey: PERSONAL_PARTITION, installationId: 'i1', appId: 'a1', title: 'Trusted App' },
      )
      const list = handlers.get('app-data:list-installations')!({}, { partitionKey: PERSONAL_PARTITION }) as unknown[]
      expect(list).toHaveLength(1)

      // Verify preload.cjs exposes fiolyAppData & fiolyAppBuilder ONLY on process.isMainFrame === true.
      const preloadSource = readFileSync(join(import.meta.dirname, 'preload.cjs'), 'utf8')
      const exposedMain = new Map<string, unknown>()
      runInNewContext(`(function(require, process){${preloadSource}})`, {
        navigator: { userActivation: { isActive: false } },
      })(
        (mod: string) => {
          expect(mod).toBe('electron')
          return {
            contextBridge: { exposeInMainWorld: (name: string, api: unknown) => exposedMain.set(name, api) },
            ipcRenderer: { sendSync: vi.fn(() => ''), send: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
          }
        },
        { isMainFrame: true, platform: 'win32' },
      )
      expect(exposedMain.has('fiolyAppData')).toBe(true)
      expect(exposedMain.has('fiolyAppBuilder')).toBe(true)
      const fiolyAppData = exposedMain.get('fiolyAppData') as Record<string, unknown>
      for (const method of ['filesList', 'filesRead', 'filesWrite', 'filesRemove', 'filesStat']) {
        expect(typeof fiolyAppData[method]).toBe('function')
      }

      // Verify all app-data:files-* IPC channels enforce trusted(event).
      isTrusted = false
      for (const channel of [
        'app-data:files-list',
        'app-data:files-read',
        'app-data:files-write',
        'app-data:files-remove',
        'app-data:files-stat',
      ]) {
        expect(() => handlers.get(channel)!({}, { partitionKey: PERSONAL_PARTITION })).toThrow('拒绝未授权')
      }
      isTrusted = true
      handlers.get('app-data:files-write')!(
        {},
        {
          partitionKey: PERSONAL_PARTITION,
          installationId: 'i1',
          path: 'exports/report.csv',
          content: 'a,b\n1,2',
        },
      )
      expect(
        handlers.get('app-data:files-list')!({}, { partitionKey: PERSONAL_PARTITION, installationId: 'i1' }),
      ).toHaveLength(1)
      expect(
        handlers.get('app-data:files-stat')!(
          {},
          { partitionKey: PERSONAL_PARTITION, installationId: 'i1', path: 'exports/report.csv' },
        ),
      ).toMatchObject({ path: 'exports/report.csv', mime: 'text/csv; charset=utf-8', sizeBytes: 7 })
      expect(
        handlers.get('app-data:files-read')!(
          {},
          { partitionKey: PERSONAL_PARTITION, installationId: 'i1', path: 'exports/report.csv' },
        ),
      ).toMatchObject({ content: 'a,b\n1,2' })
      expect(
        handlers.get('app-data:files-remove')!(
          {},
          { partitionKey: PERSONAL_PARTITION, installationId: 'i1', path: 'exports/report.csv' },
        ),
      ).toEqual({ removed: true })

      const exposedSubframe = new Map<string, unknown>()
      runInNewContext(`(function(require, process){${preloadSource}})`, {
        navigator: { userActivation: { isActive: false } },
      })(
        () => ({
          contextBridge: { exposeInMainWorld: (name: string, api: unknown) => exposedSubframe.set(name, api) },
          ipcRenderer: { sendSync: vi.fn(() => ''), send: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
        }),
        { isMainFrame: false, platform: 'win32' },
      )
      expect(exposedSubframe.size).toBe(0)
    } finally {
      bridge.closeStore()
    }
  })

  it('supports native app_files CRUD with opaque sandbox storage, traversal rejection, quotas, and partition isolation', () => {
    const dbPath = makeTempDb()
    const filesDir = join(dirname(dbPath), 'app-files')
    const store = new AppDataStore(dbPath, { maxFileBytes: 1024, maxInstallationFileBytes: 1500 })
    const alice = partitionKeyForAccount('https://fioly.test', 'srv-1', 'alice')
    const bob = partitionKeyForAccount('https://fioly.test', 'srv-1', 'bob')

    try {
      for (const part of [PERSONAL_PARTITION, alice, bob]) {
        store.putInstallation({
          partitionKey: part,
          installationId: 'inst-files',
          appId: 'docs',
          title: 'Docs',
        })
      }

      // Write UTF-8 text & binary base64 files; confirm opaque storage never mirrors logical paths on disk.
      const writtenText = store.filesWrite({
        partitionKey: alice,
        installationId: 'inst-files',
        path: 'notes/meeting.md',
        content: '# Sync notes',
      })
      expect(writtenText).toMatchObject({
        partitionKey: alice,
        installationId: 'inst-files',
        path: 'notes/meeting.md',
        mime: 'text/markdown; charset=utf-8',
        sizeBytes: 12,
        sha256: sha256Hex('# Sync notes'),
      })
      expect('content_path' in writtenText).toBe(false)
      expect(existsSync(join(filesDir, 'notes'))).toBe(false)
      const blobsAfterFirst = readdirSync(filesDir)
      expect(blobsAfterFirst).toHaveLength(1)
      expect(blobsAfterFirst[0]).toMatch(/^[a-f0-9-]{36}\.blob$/i)

      const rawPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
      const writtenBin = store.filesWrite({
        partitionKey: alice,
        installationId: 'inst-files',
        path: 'exports/invoice.pdf',
        content: rawPdf.toString('base64'),
        encoding: 'base64',
      })
      expect(writtenBin).toMatchObject({
        path: 'exports/invoice.pdf',
        mime: 'application/pdf',
        sizeBytes: rawPdf.byteLength,
      })

      // List with and without prefix; confirm partition isolation (Bob sees zero Alice files).
      expect(store.filesList(alice, 'inst-files').map((f: { path: string }) => f.path)).toEqual([
        'exports/invoice.pdf',
        'notes/meeting.md',
      ])
      expect(store.filesList(alice, 'inst-files', { prefix: 'exports/' }).map((f: { path: string }) => f.path)).toEqual([
        'exports/invoice.pdf',
      ])
      expect(store.filesList(bob, 'inst-files')).toEqual([])

      // Read text, base64, and raw bytes + stat.
      expect(store.filesRead(alice, 'inst-files', 'notes/meeting.md')).toMatchObject({
        encoding: 'utf8',
        content: '# Sync notes',
      })
      expect(store.filesRead(alice, 'inst-files', 'exports/invoice.pdf', { encoding: 'base64' })).toMatchObject({
        encoding: 'base64',
        content: rawPdf.toString('base64'),
      })
      expect(
        Buffer.from(store.filesRead(alice, 'inst-files', 'exports/invoice.pdf', { encoding: 'bytes' }).bytes),
      ).toEqual(rawPdf)
      expect(store.filesStat(alice, 'inst-files', 'exports/invoice.pdf')).toMatchObject({
        path: 'exports/invoice.pdf',
        sizeBytes: rawPdf.byteLength,
      })

      // Overwriting replaces old opaque blob without leaving orphan files behind.
      store.filesWrite({
        partitionKey: alice,
        installationId: 'inst-files',
        path: 'notes/meeting.md',
        content: '# Updated notes',
      })
      expect(readdirSync(filesDir)).toHaveLength(2)

      // Path traversal, NUL, UNC, Windows reserved names, and NFKC fullwidth tricks MUST be rejected.
      for (const badPath of [
        '../escape.txt',
        'notes/../../secret.txt',
        'notes\\win.txt',
        'bad\0name.txt',
        '\\\\server\\share\\x.txt',
        'CON',
        'notes/NUL.txt',
        'notes/COM1.csv',
        '\uFF0E\uFF0E/escape.txt',
        'notes/.hidden.txt',
        'notes/trailing.',
        'C:/abs.txt',
      ]) {
        expect(() =>
          store.filesWrite({
            partitionKey: alice,
            installationId: 'inst-files',
            path: badPath,
            content: 'blocked',
          }),
        ).toThrow(/Invalid path/)
      }

      // Per-file cap (1024 B) and per-installation quota (1500 B) enforcement.
      expect(() =>
        store.filesWrite({
          partitionKey: bob,
          installationId: 'inst-files',
          path: 'too-big.bin',
          content: Buffer.alloc(1025, 1),
        }),
      ).toThrow(/exceeds 1024 byte limit/)

      store.filesWrite({
        partitionKey: bob,
        installationId: 'inst-files',
        path: 'part1.bin',
        content: Buffer.alloc(900, 2),
      })
      expect(() =>
        store.filesWrite({
          partitionKey: bob,
          installationId: 'inst-files',
          path: 'part2.bin',
          content: Buffer.alloc(700, 3),
        }),
      ).toThrow(/quota exceeded/i)
      // Overwriting part1.bin within quota succeeds because replaced size is subtracted!
      store.filesWrite({
        partitionKey: bob,
        installationId: 'inst-files',
        path: 'part1.bin',
        content: Buffer.alloc(1000, 4),
      })

      // Stash locks file access; restore unlocks; wipeDeleted purges rows AND opaque files on disk!
      store.stashRevoked(alice, '401_revoked')
      expect(() => store.filesList(alice, 'inst-files')).toThrow(/stashed/)
      expect(() => store.filesRead(alice, 'inst-files', 'notes/meeting.md')).toThrow(/stashed/)
      store.restorePartition(alice)
      expect(store.filesRead(alice, 'inst-files', 'notes/meeting.md')?.content).toBe('# Updated notes')

      const blobsBeforeWipe = readdirSync(filesDir).length
      expect(blobsBeforeWipe).toBe(3) // 2 for alice + 1 for bob
      const wiped = store.wipeDeleted(alice)
      expect(wiped.deletedFiles).toBe(2)
      expect(readdirSync(filesDir)).toHaveLength(1) // Only Bob's blob remains!

      // Removing Bob's file cleans up the last blob.
      expect(store.filesRemove(bob, 'inst-files', 'part1.bin')).toEqual({ removed: true })
      expect(store.filesRemove(bob, 'inst-files', 'part1.bin')).toEqual({ removed: false })
      expect(readdirSync(filesDir)).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe('native-builder (Main-process native esbuild L2)', () => {
  it('externalizes React to window.__VB_REACT__ and produces byte-for-byte deterministic output', async () => {
    const projectA = {
      kind: 'react',
      title: 'Tea Timer',
      entry: 'src/main.tsx',
      dependencies: { 'tiny-fmt': '1.0.0' },
      files: {
        'src/styles.css': '.timer { color: #2f6f4e; }',
        'src/label.ts': 'import { formatLabel } from "tiny-fmt"; export const label = (n: number) => formatLabel("Cup", n);',
        'src/main.tsx': `
          import React from 'react'
          import { createRoot } from 'react-dom/client'
          import { label } from './label'
          import './styles.css'
          function App() {
            const [count] = React.useState(3)
            return <div className="timer">{label(count)}</div>
          }
          createRoot(document.getElementById('root')!).render(<App />)
        `,
      },
    }
    // Same files in reverse insertion order to verify deterministic output independent of key order.
    const projectB = {
      ...projectA,
      files: {
        'src/main.tsx': projectA.files['src/main.tsx'],
        'src/label.ts': projectA.files['src/label.ts'],
        'src/styles.css': projectA.files['src/styles.css'],
      },
    }
    const packages = {
      'tiny-fmt': {
        entry: 'index.js',
        version: '1.0.0',
        integrity: 'sha512-test',
        files: {
          'index.js': 'export function formatLabel(name, n) { return `${name} #${n}` }',
        },
      },
    }

    const first = await buildProject({ project: projectA, packages })
    const second = await buildProject({ project: projectB, packages })

    expect(first.html).toBe(second.html)
    expect(first.js).toBe(second.js)
    expect(first.css).toBe(second.css)
    expect(first.sha256).toBe(second.sha256)
    expect(first.lock).toEqual({ 'tiny-fmt': { version: '1.0.0', integrity: 'sha512-test' } })
    expect(first.externalizedReact).toBe(true)
    expect(first.js).toContain(REACT_GLOBAL)
    expect(first.css).toContain('.timer')

    // Execute the built bundle against a mock window.__VB_REACT__ runtime to verify runtime wiring!
    let rendered: unknown
    const mockWindow = {
      [REACT_GLOBAL]: {
        react: { useState: (initial: unknown) => [initial, () => {}] },
        'react/jsx-runtime': {
          jsx: (type: unknown, props: Record<string, unknown>) =>
            typeof type === 'function' ? type(props) : { type, props },
          jsxs: (type: unknown, props: Record<string, unknown>) =>
            typeof type === 'function' ? type(props) : { type, props },
        },
        'react-dom/client': {
          createRoot: () => ({
            render: (node: unknown) => {
              rendered = node
            },
          }),
        },
      },
    }
    runInNewContext(first.js, {
      window: mockWindow,
      document: { getElementById: () => ({ id: 'root' }) },
    })
    expect(rendered).toEqual({ type: 'div', props: { className: 'timer', children: 'Cup #3' } })
  })

  it('refuses undeclared dependencies and path traversal to the host filesystem', async () => {
    await expect(
      buildProject({
        project: {
          kind: 'react',
          title: 'Escape',
          entry: 'main.ts',
          files: { 'main.ts': 'import fs from "node:fs"; console.log(fs)' },
        },
      }),
    ).rejects.toThrow(/依赖未声明/)

    await expect(
      buildProject({
        project: {
          kind: 'react',
          title: 'Traversal',
          entry: 'main.ts',
          files: { 'main.ts': 'import x from "../../package.json"; console.log(x)' },
        },
      }),
    ).rejects.toThrow(/找不到本机文件/)
  })
})
