import { computeContentDigest, isPlainObject } from '../app-sdk/index.ts'
import {
  personalPartitionId,
  utf8ByteLength,
  type AppDataStore,
  type OwnershipClass,
  type ReleaseEntry,
} from '../app-runtime/index.ts'
import { assertNoSecrets, scanRecordsForSecrets, SecretScrubError } from './scrubber.ts'
import {
  DataSpaceSyncEngine,
  listAllInstallationRecords,
} from './sync-engine.ts'
import {
  DataSpaceApiError,
  migrationCheckpointMetaKey,
  recordMapKey,
  syncStateMetaKey,
  type DataSpaceClient,
  type FrozenSeedOp,
  type MigrationCheckpoint,
  type MigrationPreview,
  type QueuedSyncOpPayload,
  type SpaceMode,
  type SyncBindingState,
} from './types.ts'

let migrationIdCounter = 0

function generateId(prefix: string): string {
  const ts = String(Date.now()).padStart(13, '0')
  const seq = String(++migrationIdCounter).padStart(6, '0')
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
  return `${prefix}_${ts}_${seq}_${rand}`
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) return false
  }
  return true
}

async function resolveReleaseInfo(
  store: AppDataStore,
  partitionId: string,
  installationId: string,
): Promise<{
  appId: string
  releaseId: string
  releaseDigest: string
  title: string
  release: ReleaseEntry | null
}> {
  const inst = await store.installations.get(partitionId, installationId)
  const release = inst?.releaseId ? await store.releases.get(inst.releaseId) : null
  const appId = inst?.appId ?? release?.appId ?? installationId
  const releaseId = inst?.releaseId ?? release?.releaseId ?? `${appId}@v1`
  const releaseDigest =
    release?.contentDigest ??
    (release?.compiledHtml ? await computeContentDigest(release.compiledHtml) : await computeContentDigest(releaseId))
  const title = release?.manifest.title ?? appId
  return { appId, releaseId, releaseDigest, title, release }
}

/**
 * Produces an explicit user-confirmable preview BEFORE any local app data leaves the device.
 * Reports exact `recordCount`, `totalBytes`, `releaseDigest`, `blockedSecrets`, and `targetMode`.
 */
export async function previewPromotion(
  store: AppDataStore,
  partitionKey: string,
  installationId: string,
  scope: string,
  options: { targetMode?: SpaceMode; collections?: string[] } = {},
): Promise<MigrationPreview> {
  const targetMode: SpaceMode = options.targetMode ?? 'personal'
  const [{ appId, releaseId, releaseDigest }, { collections, records }, filePaths] = await Promise.all([
    resolveReleaseInfo(store, partitionKey, installationId),
    listAllInstallationRecords(store, partitionKey, installationId, options.collections),
    store.files.list(partitionKey, installationId),
  ])

  const files: Array<{ path: string; content: string }> = []
  let totalBytes = 0

  for (const rec of records) {
    totalBytes += utf8ByteLength(JSON.stringify(rec))
  }
  for (const path of filePaths) {
    const content = (await store.files.read(partitionKey, installationId, path)) ?? ''
    files.push({ path, content })
    totalBytes += utf8ByteLength(path) + utf8ByteLength(content)
  }

  const blockedSecrets = scanRecordsForSecrets(records, files)

  return {
    partitionId: partitionKey,
    installationId,
    scope,
    targetMode,
    appId,
    releaseId,
    releaseDigest,
    recordCount: records.length,
    fileCount: files.length,
    totalBytes,
    collections,
    blockedSecrets,
    canProceed: blockedSecrets.length === 0,
    generatedAt: Date.now(),
  }
}

export async function getMigrationCheckpoint(
  store: AppDataStore,
  partitionId: string,
  installationId: string,
): Promise<MigrationCheckpoint | null> {
  return (await store.meta.get<MigrationCheckpoint>(migrationCheckpointMetaKey(partitionId, installationId))) ?? null
}

/**
 * Explicitly cancels an incomplete migration checkpoint without touching any local records.
 */
export async function cancelMigration(
  store: AppDataStore,
  partitionId: string,
  installationId: string,
): Promise<void> {
  const key = migrationCheckpointMetaKey(partitionId, installationId)
  const existing = await store.meta.get<MigrationCheckpoint>(key)
  if (existing && existing.status === 'migrating') {
    await store.meta.set(key, {
      ...existing,
      status: 'cancelled',
      updatedAt: Date.now(),
    } satisfies MigrationCheckpoint)
  }
  const syncKey = syncStateMetaKey(partitionId, installationId)
  const syncState = await store.meta.get<SyncBindingState>(syncKey)
  if (syncState && syncState.status === 'migrating') {
    await store.meta.set(syncKey, {
      ...syncState,
      mode: 'local',
      status: 'local',
    } satisfies SyncBindingState)
  }
}

export type PromoteToRemoteOptions = {
  store: AppDataStore
  client: DataSpaceClient
  partitionId: string
  installationId: string
  scope: string
  targetMode: SpaceMode
  /** When true (default), uploads the local release artifact via `POST /api/apps/releases` before creating space. */
  uploadRelease?: boolean
  title?: string
  collections?: string[]
  /** Optional subjectId assigned to seeded records (e.g. when promoting into a Shared space). */
  defaultSubjectId?: string
  /** Optional signal to abort network requests cleanly. */
  signal?: AbortSignal
  /** Optional custom migrationId generator (useful for deterministic tests). */
  migrationId?: string
}

export type PromoteResult =
  | {
      status: 'synced'
      migrationId: string
      spaceId: string
      grantId: string
      releaseId: string
      releaseDigest: string
      cursor: number
      seededCount: number
      postSnapshotFlushedCount: number
      checkpoint: MigrationCheckpoint
    }
  | {
      status: 'migrating'
      resumable: true
      migrationId: string
      checkpoint: MigrationCheckpoint
      error: string
    }

function buildSeedOps(
  migrationId: string,
  records: ReadonlyArray<{ collection: string; id: string; body: unknown }>,
  defaultSubjectId?: string,
): FrozenSeedOp[] {
  // Detect any cross-collection recordId collisions so the standard format remains exact `migrate:<migrationId>:<recordId>`.
  const idCounts = new Map<string, number>()
  for (const rec of records) {
    idCounts.set(rec.id, (idCounts.get(rec.id) ?? 0) + 1)
  }
  return records.map(rec => {
    const uniqueRecordId = (idCounts.get(rec.id) ?? 0) === 1
    const opId = uniqueRecordId
      ? `migrate:${migrationId}:${rec.id}`
      : `migrate:${migrationId}:${rec.collection}:${rec.id}`
    const bodySubject =
      isPlainObject(rec.body) && typeof rec.body.subjectId === 'string'
        ? rec.body.subjectId
        : defaultSubjectId
    return {
      opId,
      collection: rec.collection,
      recordId: rec.id,
      body: structuredClone(rec.body),
      ...(bodySubject ? { subjectId: bodySubject } : {}),
      uploaded: false,
    }
  })
}

function buildObjectPatch(
  frozenBody: unknown,
  currentBody: unknown,
): { op: 'update' | 'put'; patch?: Record<string, unknown>; baseValues?: Record<string, unknown>; body?: unknown; replace?: boolean } {
  if (!isPlainObject(frozenBody) || !isPlainObject(currentBody)) {
    return { op: 'put', body: structuredClone(currentBody), replace: true }
  }
  const patch: Record<string, unknown> = {}
  const baseValues: Record<string, unknown> = {}
  for (const key of Object.keys(currentBody)) {
    if (!deepEqual(frozenBody[key], currentBody[key])) {
      patch[key] = structuredClone(currentBody[key])
      if (Object.hasOwn(frozenBody, key) && frozenBody[key] !== undefined) {
        baseValues[key] = structuredClone(frozenBody[key])
      }
    }
  }
  // If any keys were removed from the object, issue a full object replacement to preserve exact shape.
  for (const key of Object.keys(frozenBody)) {
    if (!Object.hasOwn(currentBody, key)) {
      return { op: 'put', body: structuredClone(currentBody), replace: true }
    }
  }
  return { op: 'update', patch, baseValues }
}

/**
 * Promotes a local installation to Personal Sync or Shared DataSpace using the **Frozen Migration Manifest** pattern:
 *
 * 1. Freezes an immutable migration snapshot (`migrationId`, `opId = migrate:<migrationId>:<recordId>` with frozen seed payload)
 *    persisted in `store.meta` BEFORE any network I/O.
 * 2. Blocks any private fields or embedded secrets before leaving the local device (`SecretScrubError`).
 * 3. Uploads release (if opted in) -> creates space -> uploads immutable frozen seed records.
 * 4. If the server is unreachable mid-migration, preserves a resumable `migrating` checkpoint while keeping the
 *    local installation 100% usable offline (never loses data or silently uploads).
 * 5. Routes any concurrent/offline post-snapshot user edits strictly into `app_outbox` with `baseRevision = 1`
 *    (or `0` for newly created records) and flushes them ONLY AFTER the frozen seed batch completes!
 */
export async function promoteToRemote(options: PromoteToRemoteOptions): Promise<PromoteResult> {
  const { store, client, partitionId, installationId, scope, targetMode, signal } = options
  const checkpointKey = migrationCheckpointMetaKey(partitionId, installationId)
  const syncKey = syncStateMetaKey(partitionId, installationId)

  const releaseInfo = await resolveReleaseInfo(store, partitionId, installationId)
  let checkpoint = await store.meta.get<MigrationCheckpoint>(checkpointKey)

  if (!checkpoint || checkpoint.status !== 'migrating') {
    // Fresh migration: scan local records & files for secrets before creating frozen manifest.
    const { collections, records } = await listAllInstallationRecords(
      store,
      partitionId,
      installationId,
      options.collections,
    )
    const filePaths = await store.files.list(partitionId, installationId)
    const files = await Promise.all(
      filePaths.map(async path => ({
        path,
        content: (await store.files.read(partitionId, installationId, path)) ?? '',
      })),
    )

    const findings = scanRecordsForSecrets(records, files)
    if (findings.length > 0) {
      throw new SecretScrubError(findings)
    }

    const migrationId = options.migrationId ?? generateId('mig')
    const now = Date.now()
    checkpoint = {
      migrationId,
      partitionId,
      installationId,
      scope,
      appId: releaseInfo.appId,
      releaseId: releaseInfo.releaseId,
      releaseDigest: releaseInfo.releaseDigest,
      targetMode,
      title: options.title ?? releaseInfo.title,
      uploadRelease: options.uploadRelease !== false,
      releaseUploaded: false,
      status: 'migrating',
      seedOps: buildSeedOps(migrationId, records, options.defaultSubjectId),
      createdAt: now,
      updatedAt: now,
    }
    await store.meta.set(checkpointKey, checkpoint)

    const existingSync = (await store.meta.get<SyncBindingState>(syncKey)) ?? {
      mode: 'local',
      status: 'local',
      cursor: 0,
      serverRevisions: {},
      serverBaseBodies: {},
      collections: [],
      conflicts: [],
      rejectedOps: [],
      blockedSecrets: [],
    }
    await store.meta.set(syncKey, {
      ...existingSync,
      status: 'migrating',
      collections: Array.from(new Set([...existingSync.collections, ...collections])).sort(),
    } satisfies SyncBindingState)
  }

  const persistCheckpoint = async (patch?: Partial<MigrationCheckpoint>) => {
    checkpoint = {
      ...checkpoint!,
      ...patch,
      updatedAt: Date.now(),
    }
    await store.meta.set(checkpointKey, checkpoint)
  }

  try {
    // Step 1: Upload release artifact if opted in and not yet uploaded.
    if (checkpoint.uploadRelease && !checkpoint.releaseUploaded) {
      const release = releaseInfo.release
      if (release) {
        await client.publishRelease(
          {
            appId: release.appId,
            releaseId: release.releaseId,
            version: release.version,
            sdkVersion: release.sdkVersion,
            reactRuntimeVersion: release.reactRuntimeVersion,
            contentDigest: release.contentDigest,
            title: release.manifest.title,
            kind: release.manifest.kind,
            entry: release.manifest.entry,
            compiledHtml: release.compiledHtml,
            manifest: release.manifest,
          },
          signal,
        )
      }
      await persistCheckpoint({ releaseUploaded: true })
    }

    // Step 2: Create space idempotently (keyed by migrationId) if not yet created.
    if (!checkpoint.spaceId || !checkpoint.grantId) {
      const space = await client.createSpace(
        {
          appId: checkpoint.appId,
          releaseId: checkpoint.releaseId,
          releaseDigest: checkpoint.releaseDigest,
          mode: checkpoint.targetMode,
          title: checkpoint.title,
          mergeableFields: releaseInfo.release?.manifest.mergeableFields,
          idempotencyKey: `migrate:${checkpoint.migrationId}`,
        },
        signal,
      )
      await persistCheckpoint({ spaceId: space.spaceId, grantId: space.grantId })
    }

    // Step 3: Upload immutable frozen seed records one-by-one using deterministic opId = migrate:<migrationId>:<recordId>.
    // Never reads mutable live records during seed upload -> immune to interrupted offline edits!
    let latestCursor = 0
    for (let i = 0; i < checkpoint.seedOps.length; i++) {
      const seed = checkpoint.seedOps[i]
      if (seed.uploaded) continue

      // Defense-in-depth scrub on frozen payload before network send.
      assertNoSecrets(seed.body, { collection: seed.collection, recordId: seed.recordId })

      const res = await client.submitOps(
        checkpoint.spaceId!,
        {
          grantId: checkpoint.grantId!,
          ops: [
            {
              opId: seed.opId,
              op: 'insert',
              collection: seed.collection,
              recordId: seed.recordId,
              baseRevision: 0,
              body: seed.body,
              ...(seed.subjectId ? { subjectId: seed.subjectId } : {}),
              ...(seed.uniqueKey ? { uniqueKey: seed.uniqueKey } : {}),
            },
          ],
        },
        signal,
      )
      const receipt = res.results[0]
      latestCursor = Math.max(latestCursor, res.cursor)
      seed.uploaded = true
      seed.serverRevision = receipt?.revision ?? 1
      await persistCheckpoint({ seedOps: checkpoint.seedOps })
    }

    // Step 4: Reconcile any direct local store edits made after snapshot freeze that were not already
    // routed into app_outbox via DataSpaceSyncEngine, strictly assigning baseRevision = 1 for seeded records!
    const existingOutbox = await store.outbox.list(partitionId, installationId)
    const outboxTrackedKeys = new Set(
      existingOutbox
        .filter(e => e.status === 'pending' && e.collection && e.recordId)
        .map(e => recordMapKey(e.collection!, e.recordId!)),
    )

    // Attach spaceId to any post-migration outbox ops that were enqueued before spaceId was assigned.
    const seedCollections = Array.from(new Set(checkpoint.seedOps.map(s => s.collection)))
    const { collections: liveCollections, records: liveRecords } = await listAllInstallationRecords(
      store,
      partitionId,
      installationId,
      [...seedCollections, ...(options.collections ?? [])],
    )
    const liveMap = new Map(liveRecords.map(r => [recordMapKey(r.collection, r.id), r]))
    const seedMap = new Map(checkpoint.seedOps.map(s => [recordMapKey(s.collection, s.recordId), s]))

    for (const seed of checkpoint.seedOps) {
      const key = recordMapKey(seed.collection, seed.recordId)
      if (outboxTrackedKeys.has(key)) continue
      const current = liveMap.get(key)
      if (!current) {
        // Seeded record was deleted offline during migration -> enqueue delete at baseRevision = 1.
        const payload: QueuedSyncOpPayload = {
          opId: generateId('op_postmig'),
          op: 'delete',
          collection: seed.collection,
          recordId: seed.recordId,
          baseRevision: seed.serverRevision ?? 1,
          ...(seed.subjectId ? { subjectId: seed.subjectId } : {}),
          postMigration: true,
        }
        await store.outbox.enqueue({
          id: payload.opId,
          partitionId,
          installationId,
          appId: checkpoint.appId,
          spaceId: checkpoint.spaceId,
          op: 'delete',
          collection: seed.collection,
          recordId: seed.recordId,
          payload,
        })
      } else if (!deepEqual(seed.body, current.body)) {
        // Seeded record was edited offline during migration -> enqueue update at baseRevision = 1!
        const diff = buildObjectPatch(seed.body, current.body)
        const payload: QueuedSyncOpPayload = {
          opId: generateId('op_postmig'),
          op: diff.op,
          collection: seed.collection,
          recordId: seed.recordId,
          baseRevision: seed.serverRevision ?? 1,
          ...(diff.patch !== undefined ? { patch: diff.patch } : {}),
          ...(diff.baseValues !== undefined ? { baseValues: diff.baseValues } : {}),
          ...(diff.body !== undefined ? { body: diff.body } : {}),
          ...(diff.replace ? { replace: true } : {}),
          ...(seed.subjectId ? { subjectId: seed.subjectId } : {}),
          postMigration: true,
        }
        await store.outbox.enqueue({
          id: payload.opId,
          partitionId,
          installationId,
          appId: checkpoint.appId,
          spaceId: checkpoint.spaceId,
          op: payload.op,
          collection: seed.collection,
          recordId: seed.recordId,
          payload,
        })
      }
    }

    // Any brand-new local record created after snapshot freeze (not in seedOps) -> enqueue insert at baseRevision = 0.
    for (const current of liveRecords) {
      const key = recordMapKey(current.collection, current.id)
      if (seedMap.has(key) || outboxTrackedKeys.has(key)) continue
      const bodySubject =
        isPlainObject(current.body) && typeof current.body.subjectId === 'string'
          ? current.body.subjectId
          : options.defaultSubjectId
      const payload: QueuedSyncOpPayload = {
        opId: generateId('op_postmig'),
        op: 'insert',
        collection: current.collection,
        recordId: current.id,
        baseRevision: 0,
        body: structuredClone(current.body),
        ...(bodySubject ? { subjectId: bodySubject } : {}),
        postMigration: true,
      }
      await store.outbox.enqueue({
        id: payload.opId,
        partitionId,
        installationId,
        appId: checkpoint.appId,
        spaceId: checkpoint.spaceId,
        op: 'insert',
        collection: current.collection,
        recordId: current.id,
        payload,
      })
    }

    // Step 5: Commit synced binding state with revision=1 for all frozen seed records, then mark migration completed
    // so DataSpaceSyncEngine can immediately flush all post-snapshot app_outbox edits!
    const serverRevisions: Record<string, number> = {}
    const serverBaseBodies: Record<string, unknown> = {}
    for (const seed of checkpoint.seedOps) {
      const key = recordMapKey(seed.collection, seed.recordId)
      serverRevisions[key] = seed.serverRevision ?? 1
      serverBaseBodies[key] = structuredClone(seed.body)
    }

    const syncState: SyncBindingState = {
      mode: checkpoint.targetMode,
      status: 'pending',
      spaceId: checkpoint.spaceId,
      grantId: checkpoint.grantId,
      role: 'owner',
      cursor: latestCursor,
      serverRevisions,
      serverBaseBodies,
      collections: Array.from(new Set([...seedCollections, ...liveCollections])).sort(),
      conflicts: [],
      rejectedOps: [],
      blockedSecrets: [],
      lastSyncedAt: Date.now(),
    }
    await store.meta.set(syncKey, syncState)

    const inst = await store.installations.get(partitionId, installationId)
    if (inst) {
      await store.installations.put({
        ...inst,
        spaceId: checkpoint.spaceId,
        updatedAt: Date.now(),
      })
    }

    await persistCheckpoint({ status: 'completed', lastError: undefined })

    // Step 6: Flush post-snapshot outbox ops strictly AFTER frozen seed batch completed!
    const engine = new DataSpaceSyncEngine({
      store,
      partitionId,
      installationId,
      appId: checkpoint.appId,
      client,
    })
    const pushRes = await engine.pushOutbox(signal)
    const pullRes = pushRes.offline ? undefined : await engine.pullChanges({ signal })

    return {
      status: 'synced',
      migrationId: checkpoint.migrationId,
      spaceId: checkpoint.spaceId!,
      grantId: checkpoint.grantId!,
      releaseId: checkpoint.releaseId,
      releaseDigest: checkpoint.releaseDigest,
      cursor: pullRes?.cursor ?? latestCursor,
      seededCount: checkpoint.seedOps.length,
      postSnapshotFlushedCount: pushRes.pushed,
      checkpoint,
    }
  } catch (error) {
    // If server is unreachable mid-migration, keep local installation 100% usable with explicit resumable checkpoint!
    if (error instanceof DataSpaceApiError && error.isNetworkError) {
      await persistCheckpoint({ status: 'migrating', lastError: error.message })
      return {
        status: 'migrating',
        resumable: true,
        migrationId: checkpoint.migrationId,
        checkpoint,
        error: error.message,
      }
    }
    throw error
  }
}

/**
 * Resumes an interrupted migration using its persisted immutable frozen checkpoint.
 */
export async function resumePromotion(
  options: Omit<PromoteToRemoteOptions, 'targetMode' | 'migrationId'> & { targetMode?: SpaceMode },
): Promise<PromoteResult> {
  const existing = await getMigrationCheckpoint(options.store, options.partitionId, options.installationId)
  if (!existing || existing.status !== 'migrating') {
    throw new Error(`No resumable migration checkpoint found for "${options.installationId}".`)
  }
  return promoteToRemote({
    ...options,
    targetMode: options.targetMode ?? existing.targetMode,
    uploadRelease: existing.uploadRelease,
    title: existing.title,
    migrationId: existing.migrationId,
  })
}

export type ForkSharedToLocalOptions = {
  store: AppDataStore
  sourcePartitionId: string
  sourceInstallationId: string
  /** Target local/personal partition (defaults to device Personal Mode partition). */
  targetPartitionId?: string
  /** Optional new installationId (defaults to generated fork id). */
  targetInstallationId?: string
  /** Optional new local spaceId (defaults to brand-new `local_<uuid>`). */
  localSpaceId?: string
  targetOwnership?: OwnershipClass
  collections?: string[]
  /** Optional record predicate to export only a subset of visible records. */
  filter?: (record: { collection: string; id: string; body: unknown }) => boolean
}

export type ForkSharedToLocalResult = {
  sourceSpaceId?: string
  localSpaceId: string
  targetPartitionId: string
  targetInstallationId: string
  appId: string
  releaseId: string
  recordCount: number
  fileCount: number
}

/**
 * Shared → Local Fork:
 * Exports authorized visible records and files from a shared space installation into a brand-new
 * local `spaceId` in a local partition without mutating the shared space authority or outbox.
 */
export async function forkSharedToLocal(
  options: ForkSharedToLocalOptions,
): Promise<ForkSharedToLocalResult> {
  const { store, sourcePartitionId, sourceInstallationId } = options
  const targetPartitionId = options.targetPartitionId ?? personalPartitionId('local')
  const targetInstallationId = options.targetInstallationId ?? generateId(`fork_${sourceInstallationId}`)
  const localSpaceId = options.localSpaceId ?? generateId('local_space')

  // Ensure target partition is registered & active (Personal/device ownership by default).
  const existingTargetPart = await store.partitions.get(targetPartitionId)
  if (!existingTargetPart) {
    await store.partitions.register({
      partitionId: targetPartitionId,
      ownership: options.targetOwnership ?? (targetPartitionId.startsWith('device:') ? 'device' : 'account'),
    })
  }

  const [sourceSyncState, sourceInstall, { collections, records }, filePaths] = await Promise.all([
    store.meta.get<SyncBindingState>(syncStateMetaKey(sourcePartitionId, sourceInstallationId)),
    store.installations.get(sourcePartitionId, sourceInstallationId),
    listAllInstallationRecords(store, sourcePartitionId, sourceInstallationId, options.collections),
    store.files.list(sourcePartitionId, sourceInstallationId),
  ])

  const visibleRecords = options.filter ? records.filter(options.filter) : records
  let recordCount = 0
  for (const rec of visibleRecords) {
    await store.put(targetPartitionId, targetInstallationId, rec.collection, rec.id, structuredClone(rec.body))
    recordCount++
  }

  let fileCount = 0
  for (const path of filePaths) {
    const content = await store.files.read(sourcePartitionId, sourceInstallationId, path)
    if (content !== null) {
      await store.files.write(targetPartitionId, targetInstallationId, path, content)
      fileCount++
    }
  }

  const appId = sourceInstall?.appId ?? sourceInstallationId
  const releaseId = sourceInstall?.releaseId ?? `${appId}@v1`
  const now = Date.now()
  await store.installations.put({
    installationId: targetInstallationId,
    appId,
    releaseId,
    spaceId: localSpaceId,
    scope: targetPartitionId,
    partitionId: targetPartitionId,
    ownership: options.targetOwnership ?? (targetPartitionId.startsWith('device:') ? 'device' : 'account'),
    installedAt: now,
    updatedAt: now,
    state: 'installed',
  })

  // Initialize target fork as strictly local-only (disconnected from the shared space authority!).
  const forkSyncState: SyncBindingState = {
    mode: 'local',
    status: 'local',
    spaceId: localSpaceId,
    cursor: 0,
    serverRevisions: {},
    serverBaseBodies: {},
    collections,
    conflicts: [],
    rejectedOps: [],
    blockedSecrets: [],
  }
  await store.meta.set(syncStateMetaKey(targetPartitionId, targetInstallationId), forkSyncState)

  return {
    sourceSpaceId: sourceSyncState?.spaceId ?? sourceInstall?.spaceId,
    localSpaceId,
    targetPartitionId,
    targetInstallationId,
    appId,
    releaseId,
    recordCount,
    fileCount,
  }
}
