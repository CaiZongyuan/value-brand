import {
  applyRecordUpdate,
  computeContentDigest,
  isPlainObject,
  isSafeName,
  type AppRecord,
  type AppSdkTransport,
  type DbBatchOp,
  type DbChangeEvent,
  type DbListOptions,
  type DbUpdateOptions,
} from '../app-sdk/index.ts'
import {
  AppStoreError,
  type AppDataStore,
  type OutboxEntry,
  type OwnershipClass,
  type StateLifecycleManager,
} from '../app-runtime/index.ts'
import { followEvents } from '../client-runtime/events.ts'
import { assertNoSecrets, scanValueForSecrets } from './scrubber.ts'
import {
  DataSpaceApiError,
  isFieldMergeConflictPayload,
  isGrantMismatchPayload,
  isSnapshotRequiredPayload,
  isUniqueKeyConflictPayload,
  migrationCheckpointMetaKey,
  recordMapKey,
  syncStateMetaKey,
  type AcceptInviteResponse,
  type BlockedSecretFinding,
  type ConflictEntry,
  type ConflictResolution,
  type DataSpaceClient,
  type MigrationCheckpoint,
  type QueuedSyncOpPayload,
  type RejectedOpEntry,
  type ReleaseWire,
  type RevocationNotice,
  type SpaceActionResponse,
  type SpaceDescriptor,
  type SpaceMode,
  type SpaceOpWire,
  type SpaceRole,
  type SpaceSnapshotResponse,
  type SyncBindingState,
  type SyncStatus,
} from './types.ts'

export type SyncEngineEvent =
  | { type: 'status_changed'; previousStatus: SyncStatus; status: SyncStatus }
  | { type: 'conflict_recorded'; conflict: ConflictEntry }
  | { type: 'conflict_resolved'; conflictId: string; resolution: ConflictResolution }
  | { type: 'op_rejected'; rejected: RejectedOpEntry }
  | { type: 'secret_blocked'; opId: string; collection: string; recordId: string; findings: BlockedSecretFinding[] }
  | { type: 'subject_revoked'; collection: string; recordId: string; seq: number }
  | { type: 'revoked'; notice: RevocationNotice }
  | { type: 'snapshot_applied'; cursor: number; recordCount: number }
  | { type: 'synced'; cursor: number; pushed: number; pulled: number }

export type WriteRecordOptions = {
  opId?: string
  uniqueKey?: string
  subjectId?: string
}

export type PushOutboxResult = {
  status: SyncStatus
  pushed: number
  deferred?: boolean
  conflicts: ConflictEntry[]
  rejectedOps: RejectedOpEntry[]
  blockedSecrets: Array<{ opId: string; collection: string; recordId: string; findings: BlockedSecretFinding[] }>
  revoked?: boolean
  snapshotResynced?: boolean
  offline?: boolean
}

export type PullChangesResult = {
  status: SyncStatus
  applied: number
  deleted: number
  revokedSubjects: Array<{ collection: string; recordId: string; seq: number }>
  cursor: number
  snapshotResynced: boolean
  revoked?: boolean
  offline?: boolean
}

export type DataSpaceSyncEngineOptions = {
  store: AppDataStore
  partitionId: string
  installationId: string
  appId: string
  client?: DataSpaceClient
  lifecycle?: StateLifecycleManager
  accountId?: string
  onLocalAction?: (name: string, input: unknown) => Promise<unknown>
  onPlugin?: (name: string, input: unknown) => Promise<unknown>
  createOpId?: () => string
}

let monotonicOpCounter = 0

function defaultId(prefix: string): string {
  const ts = String(Date.now()).padStart(13, '0')
  const seq = String(++monotonicOpCounter).padStart(6, '0')
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
  return `${prefix}_${ts}_${seq}_${rand}`
}

function createInitialState(): SyncBindingState {
  return {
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
}

/**
 * Discovers all collection names ever written or declared for an installation using only public AppDataStore APIs.
 */
export async function discoverInstallationCollections(
  store: AppDataStore,
  partitionId: string,
  installationId: string,
  extraCollections: string[] = [],
): Promise<string[]> {
  const collections = new Set<string>(extraCollections.filter(c => isSafeName(c)))

  const state = await store.meta.get<SyncBindingState>(syncStateMetaKey(partitionId, installationId))
  if (state?.collections) {
    for (const c of state.collections) {
      if (isSafeName(c)) collections.add(c)
    }
  }

  const install = await store.installations.get(partitionId, installationId)
  if (install?.releaseId) {
    const release = await store.releases.get(install.releaseId)
    if (release?.manifest.dataSchema) {
      for (const col of Object.keys(release.manifest.dataSchema)) {
        if (isSafeName(col)) collections.add(col)
      }
    }
  }

  // Paginate the local change log to discover every collection written directly to AppDataStore.
  let afterSeq = 0
  for (let page = 0; page < 500; page++) {
    const entries = await store.changes.list(partitionId, installationId, afterSeq, 200)
    if (entries.length === 0) break
    for (const entry of entries) {
      if (isSafeName(entry.collection)) collections.add(entry.collection)
      if (entry.seq > afterSeq) afterSeq = entry.seq
    }
    if (entries.length < 200) break
  }

  return Array.from(collections).sort()
}

/**
 * Lists every live AppRecord across all discovered collections for `(partitionId, installationId)`.
 */
export async function listAllInstallationRecords(
  store: AppDataStore,
  partitionId: string,
  installationId: string,
  extraCollections: string[] = [],
): Promise<{ collections: string[]; records: AppRecord[] }> {
  const collections = await discoverInstallationCollections(store, partitionId, installationId, extraCollections)
  const records: AppRecord[] = []
  for (const collection of collections) {
    let cursor: string | undefined
    for (let page = 0; page < 1000; page++) {
      const res = await store.list(partitionId, installationId, collection, {
        limit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      records.push(...res.items)
      if (!res.nextCursor) break
      cursor = res.nextCursor
    }
  }
  return { collections, records }
}

function isQueuedPayload(value: unknown): value is QueuedSyncOpPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as Record<string, unknown>).opId === 'string' &&
      typeof (value as Record<string, unknown>).collection === 'string' &&
      typeof (value as Record<string, unknown>).recordId === 'string',
  )
}

function extractBaseValues(
  baseBody: unknown,
  patch: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainObject(patch)) return undefined
  const baseValues: Record<string, unknown> = {}
  const baseObj = isPlainObject(baseBody) ? baseBody : {}
  for (const key of Object.keys(patch)) {
    if (Object.hasOwn(baseObj, key) && baseObj[key] !== undefined) {
      baseValues[key] = structuredClone(baseObj[key])
    }
  }
  return baseValues
}

function stripUndefinedProps<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

function inferSubjectId(
  explicit: string | undefined,
  bodyOrPatch: unknown,
  fallback: string | undefined,
): string | undefined {
  if (explicit) return explicit
  if (isPlainObject(bodyOrPatch) && typeof bodyOrPatch.subjectId === 'string' && bodyOrPatch.subjectId) {
    return bodyOrPatch.subjectId
  }
  return fallback
}

function toWireOp(payload: QueuedSyncOpPayload): SpaceOpWire {
  return {
    opId: payload.opId,
    op: payload.op,
    collection: payload.collection,
    recordId: payload.recordId,
    baseRevision: payload.baseRevision,
    ...(payload.body !== undefined ? { body: payload.body } : {}),
    ...(payload.patch !== undefined ? { patch: payload.patch } : {}),
    ...(payload.baseValues !== undefined ? { baseValues: payload.baseValues } : {}),
    ...(payload.replace !== undefined ? { replace: payload.replace } : {}),
    ...(payload.uniqueKey !== undefined ? { uniqueKey: payload.uniqueKey } : {}),
    ...(payload.subjectId !== undefined ? { subjectId: payload.subjectId } : {}),
  }
}

/**
 * Coordinates local `AppDataStore` + `app_outbox` + DataSpace HTTP client + SSE `{seq}` change hints
 * with offline-first writes, 3-way field merge & explicit conflict resolution, secret scrubbing,
 * `unique_key` domain rejections, `revoke_subject` ghost deletion, `409 snapshot_required` atomic
 * snapshot replace, and `404` revocation cleanup (preserving already-exported local files).
 */
export class DataSpaceSyncEngine {
  readonly store: AppDataStore
  readonly partitionId: string
  readonly installationId: string
  readonly appId: string
  private client?: DataSpaceClient
  private readonly lifecycle?: StateLifecycleManager
  private readonly accountId?: string
  private readonly onLocalAction?: (name: string, input: unknown) => Promise<unknown>
  private readonly onPlugin?: (name: string, input: unknown) => Promise<unknown>
  private readonly createOpId: () => string
  private readonly listeners = new Set<(event: SyncEngineEvent) => void>()
  private realtimeFollower?: { connect: () => Promise<void>; disconnect: () => void }
  private pullInFlight: Promise<PullChangesResult> | null = null

  constructor(options: DataSpaceSyncEngineOptions) {
    this.store = options.store
    this.partitionId = options.partitionId
    this.installationId = options.installationId
    this.appId = options.appId
    this.client = options.client
    this.lifecycle = options.lifecycle
    this.accountId = options.accountId
    this.onLocalAction = options.onLocalAction
    this.onPlugin = options.onPlugin
    this.createOpId = options.createOpId ?? (() => defaultId('op'))
  }

  setClient(client: DataSpaceClient | undefined): void {
    this.client = client
  }

  subscribe(listener: (event: SyncEngineEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: SyncEngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Listeners must never break sync engine state transitions.
      }
    }
  }

  async getState(): Promise<SyncBindingState> {
    const existing = await this.store.meta.get<SyncBindingState>(
      syncStateMetaKey(this.partitionId, this.installationId),
    )
    if (existing) return existing
    const initial = createInitialState()
    await this.store.meta.set(syncStateMetaKey(this.partitionId, this.installationId), initial)
    return initial
  }

  async getStatus(): Promise<SyncStatus> {
    const checkpoint = await this.getActiveMigrationCheckpoint()
    if (checkpoint?.status === 'migrating') return 'migrating'
    return (await this.getState()).status
  }

  private async saveState(state: SyncBindingState, previousStatus?: SyncStatus): Promise<SyncBindingState> {
    await this.store.meta.set(syncStateMetaKey(this.partitionId, this.installationId), state)
    if (previousStatus !== undefined && previousStatus !== state.status) {
      this.emit({ type: 'status_changed', previousStatus, status: state.status })
    }
    return state
  }

  private async getActiveMigrationCheckpoint(): Promise<MigrationCheckpoint | null> {
    const checkpoint = await this.store.meta.get<MigrationCheckpoint>(
      migrationCheckpointMetaKey(this.partitionId, this.installationId),
    )
    if (!checkpoint || checkpoint.status !== 'migrating') return null
    return checkpoint
  }

  private trackCollection(state: SyncBindingState, collection: string): void {
    if (!state.collections.includes(collection)) {
      state.collections = [...state.collections, collection].sort()
    }
  }

  async getConflicts(): Promise<ConflictEntry[]> {
    return structuredClone((await this.getState()).conflicts)
  }

  async getRejectedOps(): Promise<RejectedOpEntry[]> {
    return structuredClone((await this.getState()).rejectedOps)
  }

  async getBlockedSecrets(): Promise<SyncBindingState['blockedSecrets']> {
    return structuredClone((await this.getState()).blockedSecrets)
  }

  async getRevocationNotice(): Promise<RevocationNotice | undefined> {
    const notice = (await this.getState()).revocationNotice
    return notice ? structuredClone(notice) : undefined
  }

  /**
   * Binds this installation to a Personal or Shared DataSpace with its active grant.
   */
  async bindSpace(binding: {
    spaceId: string
    grantId: string
    mode: SpaceMode
    role?: SpaceRole
    subjectId?: string
    cursor?: number
  }): Promise<SyncBindingState> {
    const state = await this.getState()
    const previousStatus = state.status
    state.mode = binding.mode
    state.spaceId = binding.spaceId
    state.grantId = binding.grantId
    state.role = binding.role ?? state.role
    state.subjectId = binding.subjectId
    if (binding.cursor !== undefined) state.cursor = binding.cursor
    state.revocationNotice = undefined
    state.lastError = undefined
    const pending = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    state.status = state.conflicts.length > 0 ? 'conflict' : pending.length > 0 ? 'pending' : 'synced'

    const inst = await this.store.installations.get(this.partitionId, this.installationId)
    if (inst) {
      await this.store.installations.put({
        ...inst,
        spaceId: binding.spaceId,
        updatedAt: Date.now(),
      })
    }

    return this.saveState(state, previousStatus)
  }

  /**
   * Accepts an invitation to a Shared DataSpace, verifies/caches the release artifact if available,
   * binds the fresh `grantId`, and performs an initial atomic snapshot sync.
   */
  async acceptInvite(
    inviteId: string,
    options: {
      deviceId?: string
      scope?: string
      ownership?: OwnershipClass
      pullInitialSnapshot?: boolean
      verifyReleaseDigest?: boolean
    } = {},
  ): Promise<{ invite: AcceptInviteResponse; release: ReleaseWire | null; snapshot?: SpaceSnapshotResponse }> {
    const client = this.requireClient()
    const invite = await client.acceptInvite(inviteId, { deviceId: options.deviceId })

    let release: ReleaseWire | null = null
    if (options.verifyReleaseDigest !== false) {
      release = await this.fetchAndVerifyRelease(invite.releaseId, invite.releaseDigest)
    }

    const existingInst = await this.store.installations.get(this.partitionId, this.installationId)
    const now = Date.now()
    await this.store.installations.put({
      installationId: this.installationId,
      appId: invite.appId,
      releaseId: invite.releaseId,
      spaceId: invite.spaceId,
      scope: existingInst?.scope ?? options.scope ?? this.partitionId,
      partitionId: this.partitionId,
      ownership:
        existingInst?.ownership ??
        options.ownership ??
        (this.partitionId.startsWith('device:') ? 'device' : 'account'),
      installedAt: existingInst?.installedAt ?? now,
      updatedAt: now,
      state: 'installed',
    })

    await this.bindSpace({
      spaceId: invite.spaceId,
      grantId: invite.grantId,
      mode: invite.mode,
      role: invite.role,
      subjectId: invite.subjectId,
      cursor: 0,
    })

    let snapshot: SpaceSnapshotResponse | undefined
    if (options.pullInitialSnapshot !== false) {
      snapshot = await this.resyncSnapshot()
    }

    return { invite, release, snapshot }
  }

  /**
   * Pulls a release artifact from the server, verifies its SHA-256 contentDigest, and stores it locally.
   */
  async fetchAndVerifyRelease(releaseId: string, expectedDigest?: string): Promise<ReleaseWire | null> {
    const client = this.requireClient()
    const release = await client.getRelease(releaseId)
    if (!release) return null
    const actualDigest = await computeContentDigest(release.compiledHtml)
    if (actualDigest !== release.contentDigest) {
      throw new Error(
        `Release "${releaseId}" digest mismatch: computed ${actualDigest}, wire reported ${release.contentDigest}.`,
      )
    }
    if (expectedDigest && actualDigest !== expectedDigest) {
      throw new Error(
        `Release "${releaseId}" digest mismatch: expected ${expectedDigest}, got ${actualDigest}.`,
      )
    }
    await this.store.releases.put({
      releaseId: release.releaseId,
      appId: release.appId,
      version: release.version,
      sdkVersion: release.sdkVersion,
      reactRuntimeVersion: release.reactRuntimeVersion,
      contentDigest: release.contentDigest,
      compiledHtml: release.compiledHtml,
      manifest: release.manifest,
      createdAt: release.createdAt,
    })
    return release
  }

  /**
   * Joins an existing Personal Sync or Shared Space (e.g. Device 2 pulling User A's Personal Sync),
   * verifying the release digest and hydrating the local store via atomic snapshot replace.
   */
  async joinSpace(
    space: Pick<
      SpaceDescriptor,
      'spaceId' | 'appId' | 'releaseId' | 'releaseDigest' | 'mode' | 'grantId' | 'role' | 'subjectId'
    >,
    options: { scope?: string; ownership?: OwnershipClass } = {},
  ): Promise<{ release: ReleaseWire | null; snapshot: SpaceSnapshotResponse }> {
    const release = await this.fetchAndVerifyRelease(space.releaseId, space.releaseDigest)
    const now = Date.now()
    const existingInst = await this.store.installations.get(this.partitionId, this.installationId)
    await this.store.installations.put({
      installationId: this.installationId,
      appId: space.appId,
      releaseId: space.releaseId,
      spaceId: space.spaceId,
      scope: existingInst?.scope ?? options.scope ?? this.partitionId,
      partitionId: this.partitionId,
      ownership:
        existingInst?.ownership ??
        options.ownership ??
        (this.partitionId.startsWith('device:') ? 'device' : 'account'),
      installedAt: existingInst?.installedAt ?? now,
      updatedAt: now,
      state: 'installed',
    })

    await this.bindSpace({
      spaceId: space.spaceId,
      grantId: space.grantId,
      mode: space.mode,
      role: space.role,
      subjectId: space.subjectId,
      cursor: 0,
    })

    const snapshot = await this.resyncSnapshot()
    return { release, snapshot }
  }

  // ==========================================================================
  // Offline-First Local Reads & Writes + Outbox Enqueueing
  // ==========================================================================

  get<T = unknown>(collection: string, id: string): Promise<AppRecord<T> | null> {
    return this.store.get<T>(this.partitionId, this.installationId, collection, id)
  }

  list<T = unknown>(collection: string, options?: DbListOptions) {
    return this.store.list<T>(this.partitionId, this.installationId, collection, options)
  }

  async insert<T = unknown>(
    collection: string,
    id: string,
    body: T,
    options: WriteRecordOptions = {},
  ): Promise<AppRecord<T>> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    this.assertWritable(state, checkpoint)

    const record = await this.store.insert<T>(this.partitionId, this.installationId, collection, id, body)
    this.trackCollection(state, collection)

    await this.enqueueIfSynced(state, checkpoint, {
      opId: options.opId ?? this.createOpId(),
      op: 'insert',
      collection,
      recordId: id,
      body: structuredClone(record.body),
      uniqueKey: options.uniqueKey,
      subjectId: inferSubjectId(options.subjectId, record.body, state.subjectId),
    })

    return record
  }

  async put<T = unknown>(
    collection: string,
    id: string,
    body: T,
    options: WriteRecordOptions = {},
  ): Promise<AppRecord<T>> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    this.assertWritable(state, checkpoint)

    const previous = await this.store.get(this.partitionId, this.installationId, collection, id)
    const record = await this.store.put<T>(this.partitionId, this.installationId, collection, id, body)
    this.trackCollection(state, collection)

    await this.enqueueIfSynced(
      state,
      checkpoint,
      {
        opId: options.opId ?? this.createOpId(),
        op: 'put',
        collection,
        recordId: id,
        body: structuredClone(record.body),
        uniqueKey: options.uniqueKey,
        subjectId: inferSubjectId(options.subjectId, record.body, state.subjectId),
      },
      previous?.body,
    )

    return record
  }

  async update<T = unknown>(
    collection: string,
    id: string,
    patch: unknown,
    options: DbUpdateOptions & WriteRecordOptions = {},
  ): Promise<AppRecord<T>> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    this.assertWritable(state, checkpoint)

    const previous = await this.store.get(this.partitionId, this.installationId, collection, id)
    const record = await this.store.update<T>(this.partitionId, this.installationId, collection, id, patch, {
      replace: options.replace,
      expectedVersion: options.expectedVersion,
    })
    this.trackCollection(state, collection)

    await this.enqueueIfSynced(
      state,
      checkpoint,
      {
        opId: options.opId ?? this.createOpId(),
        op: 'update',
        collection,
        recordId: id,
        patch: structuredClone(patch),
        ...(options.replace ? { replace: true } : {}),
        uniqueKey: options.uniqueKey,
        subjectId: inferSubjectId(options.subjectId, patch, inferSubjectId(undefined, record.body, state.subjectId)),
      },
      previous?.body,
    )

    return record
  }

  async delete(
    collection: string,
    id: string,
    options: { opId?: string; subjectId?: string } = {},
  ): Promise<boolean> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    this.assertWritable(state, checkpoint)

    const previous = await this.store.get(this.partitionId, this.installationId, collection, id)
    const deleted = await this.store.delete(this.partitionId, this.installationId, collection, id)
    if (!deleted) return false
    this.trackCollection(state, collection)

    await this.enqueueIfSynced(
      state,
      checkpoint,
      {
        opId: options.opId ?? this.createOpId(),
        op: 'delete',
        collection,
        recordId: id,
        subjectId: inferSubjectId(options.subjectId, previous?.body, state.subjectId),
      },
      previous?.body,
    )

    return true
  }

  async batch(ops: DbBatchOp[]): Promise<Array<AppRecord | boolean>> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    this.assertWritable(state, checkpoint)

    // Capture pre-batch bodies so baseValues are accurate for every update op.
    const previousBodies = new Map<string, unknown>()
    for (const op of ops) {
      if ('id' in op && op.id) {
        const key = recordMapKey(op.collection, op.id)
        if (!previousBodies.has(key)) {
          const rec = await this.store.get(this.partitionId, this.installationId, op.collection, op.id)
          previousBodies.set(key, rec?.body)
        }
      }
    }

    const results = await this.store.batch(this.partitionId, this.installationId, ops)
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const res = results[i]
      this.trackCollection(state, op.collection)
      if (op.op === 'delete') {
        if (res === true) {
          const prevBody = previousBodies.get(recordMapKey(op.collection, op.id))
          await this.enqueueIfSynced(
            state,
            checkpoint,
            {
              opId: this.createOpId(),
              op: 'delete',
              collection: op.collection,
              recordId: op.id,
              subjectId: inferSubjectId(undefined, prevBody, state.subjectId),
            },
            prevBody,
          )
        }
        continue
      }
      const rec = res as AppRecord
      const key = recordMapKey(op.collection, rec.id)
      const prevBody = previousBodies.get(key)
      previousBodies.set(key, rec.body)
      if (op.op === 'update') {
        await this.enqueueIfSynced(
          state,
          checkpoint,
          {
            opId: this.createOpId(),
            op: 'update',
            collection: op.collection,
            recordId: rec.id,
            patch: structuredClone(op.patch),
            ...(op.replace ? { replace: true } : {}),
            subjectId: inferSubjectId(undefined, op.patch, inferSubjectId(undefined, rec.body, state.subjectId)),
          },
          prevBody,
        )
      } else {
        await this.enqueueIfSynced(
          state,
          checkpoint,
          {
            opId: this.createOpId(),
            op: op.op,
            collection: op.collection,
            recordId: rec.id,
            body: structuredClone(rec.body),
            subjectId: inferSubjectId(undefined, rec.body, state.subjectId),
          },
          prevBody,
        )
      }
    }
    return results
  }

  private assertWritable(state: SyncBindingState, checkpoint: MigrationCheckpoint | null): void {
    if (checkpoint?.status === 'migrating') return // Local installation MUST stay 100% usable during migration!
    if (state.status === 'revoked') {
      throw new DataSpaceApiError({
        status: 404,
        code: 'space_revoked',
        message: 'Cannot write to a revoked shared space. Fork locally or accept a new invitation.',
      })
    }
  }

  private async enqueueIfSynced(
    state: SyncBindingState,
    checkpoint: MigrationCheckpoint | null,
    draft: Omit<QueuedSyncOpPayload, 'baseRevision' | 'baseValues' | 'postMigration'>,
    previousLocalBody?: unknown,
  ): Promise<void> {
    const previousStatus = state.status

    // Case 1: Active frozen migration in progress -> route post-snapshot edits strictly into app_outbox
    // with baseRevision = 1 for records in the frozen seed manifest (flushed strictly AFTER seed batch completes!).
    if (checkpoint?.status === 'migrating') {
      const seedEntry = checkpoint.seedOps.find(
        s => s.collection === draft.collection && s.recordId === draft.recordId,
      )
      const existingOutbox = await this.store.outbox.list(this.partitionId, this.installationId)
      const hasEarlierPendingForRecord = existingOutbox.some(
        e =>
          e.status === 'pending' &&
          e.collection === draft.collection &&
          e.recordId === draft.recordId,
      )
      const baseRevision = seedEntry ? 1 : 0
      const baseBodyForDiff = hasEarlierPendingForRecord
        ? previousLocalBody
        : seedEntry
          ? seedEntry.body
          : previousLocalBody
      const baseValues =
        draft.op === 'update' && !draft.replace
          ? extractBaseValues(baseBodyForDiff, draft.patch)
          : undefined

      const payload: QueuedSyncOpPayload = stripUndefinedProps({
        ...draft,
        baseRevision,
        ...(baseValues !== undefined ? { baseValues } : {}),
        postMigration: true,
      })
      await this.store.outbox.enqueue({
        id: payload.opId,
        partitionId: this.partitionId,
        installationId: this.installationId,
        appId: this.appId,
        spaceId: checkpoint.spaceId,
        op: payload.op,
        collection: payload.collection,
        recordId: payload.recordId,
        payload,
      })
      state.status = 'migrating'
      await this.saveState(state, previousStatus)
      return
    }

    // Case 2: Pure local mode (not bound to remote space) -> no remote outbox op.
    if (state.mode === 'local' || !state.spaceId) {
      await this.saveState(state, previousStatus)
      return
    }

    // Case 3: Remote Personal Sync or Shared DataSpace -> enqueue idempotent op for offline-first push.
    const key = recordMapKey(draft.collection, draft.recordId)
    const existingOutbox = await this.store.outbox.list(this.partitionId, this.installationId)
    const hasEarlierPendingForRecord = existingOutbox.some(
      e =>
        e.status === 'pending' &&
        e.collection === draft.collection &&
        e.recordId === draft.recordId,
    )
    const baseRevision = state.serverRevisions[key] ?? 0
    const baseBodyForDiff = hasEarlierPendingForRecord
      ? previousLocalBody
      : Object.hasOwn(state.serverBaseBodies, key)
        ? state.serverBaseBodies[key]
        : previousLocalBody
    const baseValues =
      draft.op === 'update' && !draft.replace
        ? extractBaseValues(baseBodyForDiff, draft.patch)
        : undefined

    const payload: QueuedSyncOpPayload = stripUndefinedProps({
      ...draft,
      baseRevision,
      ...(baseValues !== undefined ? { baseValues } : {}),
    })

    await this.store.outbox.enqueue({
      id: payload.opId,
      partitionId: this.partitionId,
      installationId: this.installationId,
      appId: this.appId,
      spaceId: state.spaceId,
      op: payload.op,
      collection: payload.collection,
      recordId: payload.recordId,
      payload,
    })

    state.status = state.conflicts.length > 0 ? 'conflict' : 'pending'
    await this.saveState(state, previousStatus)
  }

  // ==========================================================================
  // Push Outbox -> POST /api/spaces/:id/ops
  // ==========================================================================

  async pushOutbox(signal?: AbortSignal): Promise<PushOutboxResult> {
    const state = await this.getState()
    const checkpoint = await this.getActiveMigrationCheckpoint()
    if (checkpoint?.status === 'migrating') {
      return {
        status: 'migrating',
        pushed: 0,
        deferred: true,
        conflicts: [],
        rejectedOps: [],
        blockedSecrets: [],
      }
    }
    if (state.mode === 'local' || !state.spaceId || !state.grantId) {
      return {
        status: state.status,
        pushed: 0,
        conflicts: [],
        rejectedOps: [],
        blockedSecrets: [],
      }
    }
    if (state.status === 'revoked') {
      return {
        status: 'revoked',
        pushed: 0,
        conflicts: [],
        rejectedOps: [],
        blockedSecrets: [],
        revoked: true,
      }
    }

    const client = this.requireClient()
    const previousStatus = state.status
    const entries = await this.store.outbox.list(this.partitionId, this.installationId)
    const pendingEntries = entries
      .filter(e => e.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    let pushed = 0
    const newConflicts: ConflictEntry[] = []
    const newRejections: RejectedOpEntry[] = []
    const newBlocked: PushOutboxResult['blockedSecrets'] = []
    // Track baseRevision bumps & server-merged keys across chained offline ops in this push loop.
    const revisionOverrides = new Map<string, { fromRevision: number; toRevision: number }>()
    const mergedKeysInPass = new Set<string>()

    for (let idx = 0; idx < pendingEntries.length; idx++) {
      const entry = pendingEntries[idx]
      if (!isQueuedPayload(entry.payload)) {
        await this.store.outbox.ack(this.partitionId, entry.id)
        continue
      }
      const opPayload: QueuedSyncOpPayload = structuredClone(entry.payload)
      const key = recordMapKey(opPayload.collection, opPayload.recordId)
      const originalBaseRevision = opPayload.baseRevision

      // Apply sequential revision bump if an earlier op from THIS device on the same record just succeeded.
      const override = revisionOverrides.get(key)
      if (override && originalBaseRevision === override.fromRevision) {
        opPayload.baseRevision = override.toRevision
      }

      // HARD SECURITY GATE: Scrub private fields & embedded secrets BEFORE anything leaves local device!
      const valueToInspect = opPayload.op === 'update' ? opPayload.patch : opPayload.body
      const secretFindings =
        opPayload.op === 'delete'
          ? []
          : scanValueForSecrets(valueToInspect, {
              collection: opPayload.collection,
              recordId: opPayload.recordId,
            })
      if (secretFindings.length > 0) {
        await this.store.outbox.fail(
          this.partitionId,
          entry.id,
          `SECRET_BLOCKED: ${secretFindings.map(f => f.pattern).join(', ')}`,
        )
        const blockedRecord = {
          opId: opPayload.opId,
          collection: opPayload.collection,
          recordId: opPayload.recordId,
          findings: secretFindings,
        }
        newBlocked.push(blockedRecord)
        state.blockedSecrets.push({ ...blockedRecord, blockedAt: Date.now() })
        this.emit({ type: 'secret_blocked', ...blockedRecord })
        // Continue pushing other clean offline edits!
        continue
      }

      try {
        const response = await client.submitOps(
          state.spaceId,
          { grantId: state.grantId, ops: [toWireOp(opPayload)] },
          signal,
        )
        await this.store.outbox.ack(this.partitionId, entry.id)
        pushed++

        const receipt = response.results[0]
        if (receipt) {
          if (receipt.status === 'deleted') {
            delete state.serverRevisions[key]
            delete state.serverBaseBodies[key]
          } else {
            const chainBaseRevision =
              override && originalBaseRevision === override.fromRevision
                ? override.fromRevision
                : originalBaseRevision
            state.serverRevisions[key] = receipt.revision
            if (receipt.body !== undefined) {
              state.serverBaseBodies[key] = structuredClone(receipt.body)
            }
            revisionOverrides.set(key, { fromRevision: chainBaseRevision, toRevision: receipt.revision })

            if (receipt.merged) {
              mergedKeysInPass.add(key)
            }

            // If server performed a 3-way auto-merge adding remote fields, update local store once the last queued op for this record finishes.
            const hasMorePendingForRecord = pendingEntries
              .slice(idx + 1)
              .some(
                other =>
                  other.collection === opPayload.collection &&
                  other.recordId === opPayload.recordId,
              )
            if ((receipt.merged || mergedKeysInPass.has(key)) && receipt.body !== undefined && !hasMorePendingForRecord) {
              await this.store.put(
                this.partitionId,
                this.installationId,
                opPayload.collection,
                opPayload.recordId,
                receipt.body,
              )
            }
          }
        }
        state.lastSyncedAt = Date.now()
        state.lastError = undefined
      } catch (error) {
        if (!(error instanceof DataSpaceApiError)) throw error

        // 1. Offline / network unreachable -> keep pending in outbox, switch to offline cleanly!
        if (error.isNetworkError) {
          state.status = 'offline'
          state.lastError = error.message
          await this.saveState(state, previousStatus)
          return {
            status: 'offline',
            pushed,
            conflicts: newConflicts,
            rejectedOps: newRejections,
            blockedSecrets: newBlocked,
            offline: true,
          }
        }

        // 2. 409 field_merge_conflict -> record structured ConflictEntry for explicit user resolution!
        if (error.status === 409 && isFieldMergeConflictPayload(error.body)) {
          const payload = error.body
          const primary = payload.conflicts[0] ?? {
            field: '*',
            baseValue: opPayload.baseValues,
            serverValue: payload.serverBody,
            clientValue: opPayload.patch ?? opPayload.body,
          }
          const conflict: ConflictEntry = {
            conflictId: defaultId('conflict'),
            spaceId: state.spaceId,
            installationId: this.installationId,
            opId: opPayload.opId,
            collection: opPayload.collection,
            recordId: opPayload.recordId,
            baseRevision: opPayload.baseRevision,
            serverRevision: payload.serverRevision,
            serverBody: structuredClone(payload.serverBody),
            clientPatch: structuredClone(opPayload.patch ?? opPayload.body),
            fields: structuredClone(payload.conflicts),
            field: primary.field,
            baseValue: structuredClone(primary.baseValue),
            serverValue: structuredClone(primary.serverValue),
            clientValue: structuredClone(primary.clientValue),
            createdAt: Date.now(),
          }
          state.conflicts = [
            ...state.conflicts.filter(c => c.opId !== conflict.opId),
            conflict,
          ]
          // Remove from active outbox so it won't spin-fail; tracked cleanly in state.conflicts until resolved.
          await this.store.outbox.ack(this.partitionId, entry.id)
          newConflicts.push(conflict)
          this.emit({ type: 'conflict_recorded', conflict })
          continue
        }

        // 3. 409 unique_key_conflict -> remove rejected booking op & surface authoritative server state!
        if (error.status === 409 && isUniqueKeyConflictPayload(error.body)) {
          const payload = error.body
          await this.store.outbox.ack(this.partitionId, entry.id)
          // Remove optimistic local record that lost the uniqueKey race.
          if (opPayload.op === 'insert' || opPayload.op === 'put') {
            await this.store.delete(
              this.partitionId,
              this.installationId,
              opPayload.collection,
              opPayload.recordId,
            )
          }
          if (payload.existingRecord) {
            const auth = payload.existingRecord
            this.trackCollection(state, auth.collection)
            await this.store.put(
              this.partitionId,
              this.installationId,
              auth.collection,
              auth.recordId,
              auth.body,
            )
            const authKey = recordMapKey(auth.collection, auth.recordId)
            state.serverRevisions[authKey] = auth.revision
            state.serverBaseBodies[authKey] = structuredClone(auth.body)
          }
          const rejected: RejectedOpEntry = {
            opId: opPayload.opId,
            code: 'unique_key_conflict',
            collection: opPayload.collection,
            recordId: opPayload.recordId,
            uniqueKey: payload.uniqueKey,
            existingRecord: payload.existingRecord ?? null,
            message: payload.message,
            rejectedAt: Date.now(),
          }
          state.rejectedOps.push(rejected)
          newRejections.push(rejected)
          this.emit({ type: 'op_rejected', rejected })
          continue
        }

        // 4. 409 grant_mismatch_or_revoked -> snapshot resync or revocation cleanup!
        if (error.status === 409 && isGrantMismatchPayload(error.body)) {
          const payload = error.body
          if (payload.revoked) {
            await this.handleRevoked(state, payload.message)
            return {
              status: 'revoked',
              pushed,
              conflicts: newConflicts,
              rejectedOps: newRejections,
              blockedSecrets: newBlocked,
              revoked: true,
            }
          }
          if (payload.currentGrantId) {
            state.grantId = payload.currentGrantId
            await this.saveState(state, previousStatus)
            await this.resyncSnapshot(signal)
            return {
              status: (await this.getState()).status,
              pushed,
              conflicts: newConflicts,
              rejectedOps: newRejections,
              blockedSecrets: newBlocked,
              snapshotResynced: true,
            }
          }
          state.lastError = payload.message
          await this.saveState(state, previousStatus)
          throw error
        }

        // 5. 404 revoked -> purge shared cache cleanly while noting already-exported files remain local!
        if (error.status === 404 || error.code === 'space_revoked') {
          await this.handleRevoked(state, error.message)
          return {
            status: 'revoked',
            pushed,
            conflicts: newConflicts,
            rejectedOps: newRejections,
            blockedSecrets: newBlocked,
            revoked: true,
          }
        }

        // 6. 401 auth lifecycle -> coordinate with StateLifecycleManager (C12)
        if (error.status === 401) {
          await this.handleAuth401(error)
          throw error
        }

        // 7. 403 forbidden -> drop forbidden op and record rejection
        if (error.status === 403) {
          await this.store.outbox.ack(this.partitionId, entry.id)
          const rejected: RejectedOpEntry = {
            opId: opPayload.opId,
            code: 'forbidden',
            collection: opPayload.collection,
            recordId: opPayload.recordId,
            message: error.message,
            rejectedAt: Date.now(),
          }
          state.rejectedOps.push(rejected)
          newRejections.push(rejected)
          this.emit({ type: 'op_rejected', rejected })
          continue
        }

        throw error
      }
    }

    const remainingPending = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    state.status =
      state.conflicts.length > 0 ? 'conflict' : remainingPending.length > 0 ? 'pending' : 'synced'
    await this.saveState(state, previousStatus)

    return {
      status: state.status,
      pushed,
      conflicts: newConflicts,
      rejectedOps: newRejections,
      blockedSecrets: newBlocked,
    }
  }

  // ==========================================================================
  // Pull Changes -> GET /api/spaces/:id/changes & Atomic Snapshot Resync
  // ==========================================================================

  async pullChanges(options: { limit?: number; signal?: AbortSignal } = {}): Promise<PullChangesResult> {
    if (this.pullInFlight) return this.pullInFlight
    const promise = this.pullChangesInner(options).finally(() => {
      this.pullInFlight = null
    })
    this.pullInFlight = promise
    return promise
  }

  private async pullChangesInner(options: { limit?: number; signal?: AbortSignal }): Promise<PullChangesResult> {
    const state = await this.getState()
    if (state.mode === 'local' || !state.spaceId || !state.grantId) {
      return {
        status: state.status,
        applied: 0,
        deleted: 0,
        revokedSubjects: [],
        cursor: state.cursor,
        snapshotResynced: false,
      }
    }
    if (state.status === 'revoked') {
      return {
        status: 'revoked',
        applied: 0,
        deleted: 0,
        revokedSubjects: [],
        cursor: state.cursor,
        snapshotResynced: false,
        revoked: true,
      }
    }

    const client = this.requireClient()
    const previousStatus = state.status
    let applied = 0
    let deleted = 0
    const revokedSubjects: PullChangesResult['revokedSubjects'] = []

    const pendingOutbox = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    const pendingKeys = new Set(
      pendingOutbox
        .filter(e => e.collection && e.recordId)
        .map(e => recordMapKey(e.collection!, e.recordId!)),
    )
    const conflictKeys = new Set(state.conflicts.map(c => recordMapKey(c.collection, c.recordId)))

    for (let page = 0; page < 100; page++) {
      let response
      try {
        response = await client.getChanges(
          state.spaceId,
          { after: state.cursor, grantId: state.grantId, limit: options.limit },
          options.signal,
        )
      } catch (error) {
        if (!(error instanceof DataSpaceApiError)) throw error

        if (error.isNetworkError) {
          state.status = 'offline'
          state.lastError = error.message
          await this.saveState(state, previousStatus)
          return {
            status: 'offline',
            applied,
            deleted,
            revokedSubjects,
            cursor: state.cursor,
            snapshotResynced: false,
            offline: true,
          }
        }

        // 409 snapshot_required -> atomic GET /api/spaces/:id/snapshot replace!
        if (error.status === 409 && isSnapshotRequiredPayload(error.body)) {
          const snapshot = await this.resyncSnapshot(options.signal)
          return {
            status: (await this.getState()).status,
            applied: snapshot.records.length,
            deleted: 0,
            revokedSubjects: [],
            cursor: snapshot.cursor,
            snapshotResynced: true,
          }
        }

        // 409 grant_mismatch_or_revoked -> snapshot resync or revocation cleanup!
        if (error.status === 409 && isGrantMismatchPayload(error.body)) {
          if (error.body.revoked) {
            await this.handleRevoked(state, error.body.message)
            return {
              status: 'revoked',
              applied,
              deleted,
              revokedSubjects,
              cursor: state.cursor,
              snapshotResynced: false,
              revoked: true,
            }
          }
          if (error.body.currentGrantId) {
            state.grantId = error.body.currentGrantId
            await this.saveState(state, previousStatus)
            const snapshot = await this.resyncSnapshot(options.signal)
            return {
              status: (await this.getState()).status,
              applied: snapshot.records.length,
              deleted: 0,
              revokedSubjects: [],
              cursor: snapshot.cursor,
              snapshotResynced: true,
            }
          }
          state.lastError = error.body.message
          await this.saveState(state, previousStatus)
          throw error
        }

        // 404 revoked -> purge shared cache cleanly!
        if (error.status === 404 || error.code === 'space_revoked') {
          await this.handleRevoked(state, error.message)
          return {
            status: 'revoked',
            applied,
            deleted,
            revokedSubjects,
            cursor: state.cursor,
            snapshotResynced: false,
            revoked: true,
          }
        }

        if (error.status === 401) {
          await this.handleAuth401(error)
        }
        throw error
      }

      for (const change of response.changes) {
        const key = recordMapKey(change.collection, change.recordId)
        this.trackCollection(state, change.collection)

        if (change.kind === 'revoke_subject') {
          // Immediately remove ghost record when coach reassigns a record to another trainee!
          await this.store.delete(this.partitionId, this.installationId, change.collection, change.recordId)
          delete state.serverRevisions[key]
          delete state.serverBaseBodies[key]
          state.conflicts = state.conflicts.filter(
            c => !(c.collection === change.collection && c.recordId === change.recordId),
          )
          // Clear any queued outbox ops targeting the revoked record so they never leak.
          for (const outboxEntry of pendingOutbox) {
            if (outboxEntry.collection === change.collection && outboxEntry.recordId === change.recordId) {
              await this.store.outbox.ack(this.partitionId, outboxEntry.id)
            }
          }
          pendingKeys.delete(key)
          conflictKeys.delete(key)
          deleted++
          const info = { collection: change.collection, recordId: change.recordId, seq: change.seq }
          revokedSubjects.push(info)
          this.emit({ type: 'subject_revoked', ...info })
        } else if (change.kind === 'delete') {
          delete state.serverRevisions[key]
          delete state.serverBaseBodies[key]
          state.conflicts = state.conflicts.filter(
            c => !(c.collection === change.collection && c.recordId === change.recordId),
          )
          if (!pendingKeys.has(key)) {
            await this.store.delete(this.partitionId, this.installationId, change.collection, change.recordId)
          }
          deleted++
        } else if (change.kind === 'upsert') {
          state.serverRevisions[key] = change.revision
          if (change.body !== undefined) {
            state.serverBaseBodies[key] = structuredClone(change.body)
          }
          // Do not clobber local uncommitted edits or unresolved conflicts; let pushOutbox 3-way merge handle them.
          if (!pendingKeys.has(key) && !conflictKeys.has(key) && change.body !== undefined) {
            await this.store.put(
              this.partitionId,
              this.installationId,
              change.collection,
              change.recordId,
              change.body,
            )
            applied++
          }
        }
      }

      if (response.cursor > state.cursor) {
        state.cursor = response.cursor
      }
      if (!response.hasMore) break
    }

    const remainingPending = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    state.status =
      state.conflicts.length > 0 ? 'conflict' : remainingPending.length > 0 ? 'pending' : 'synced'
    state.lastSyncedAt = Date.now()
    state.lastError = undefined
    await this.saveState(state, previousStatus)

    return {
      status: state.status,
      applied,
      deleted,
      revokedSubjects,
      cursor: state.cursor,
      snapshotResynced: false,
    }
  }

  /**
   * Performs an atomic snapshot replace via `GET /api/spaces/:id/snapshot`.
   */
  async resyncSnapshot(signal?: AbortSignal): Promise<SpaceSnapshotResponse> {
    const state = await this.getState()
    if (!state.spaceId) {
      throw new Error('Cannot resync snapshot: installation is not bound to a DataSpace.')
    }
    const client = this.requireClient()
    const previousStatus = state.status

    let snapshot: SpaceSnapshotResponse
    try {
      snapshot = await client.getSnapshot(state.spaceId, state.grantId, signal)
    } catch (error) {
      if (error instanceof DataSpaceApiError) {
        if (error.status === 404 || error.code === 'space_revoked') {
          await this.handleRevoked(state, error.message)
          throw error
        }
        if (error.status === 409 && isGrantMismatchPayload(error.body) && error.body.revoked) {
          await this.handleRevoked(state, error.body.message)
          throw error
        }
        if (error.status === 401) {
          await this.handleAuth401(error)
        }
      }
      throw error
    }

    const snapshotCols = snapshot.records.map(r => r.collection)
    const { records: existingLocal } = await listAllInstallationRecords(
      this.store,
      this.partitionId,
      this.installationId,
      snapshotCols,
    )

    const snapshotKeys = new Set(snapshot.records.map(r => recordMapKey(r.collection, r.recordId)))
    const batchOps: DbBatchOp[] = []

    // Remove all local records absent from the authoritative snapshot.
    for (const localRec of existingLocal) {
      const key = recordMapKey(localRec.collection, localRec.id)
      if (!snapshotKeys.has(key)) {
        batchOps.push({ op: 'delete', collection: localRec.collection, id: localRec.id })
      }
    }
    // Upsert all authoritative snapshot records.
    for (const remoteRec of snapshot.records) {
      batchOps.push({
        op: 'put',
        collection: remoteRec.collection,
        id: remoteRec.recordId,
        body: structuredClone(remoteRec.body),
      })
    }

    // Apply in atomic batches (respecting AppDataStore's 200-op batch cap).
    for (let i = 0; i < batchOps.length; i += 200) {
      await this.store.batch(this.partitionId, this.installationId, batchOps.slice(i, i + 200))
    }

    const nextServerRevs: Record<string, number> = {}
    const nextServerBaseBodies: Record<string, unknown> = {}
    const nextCollections = new Set<string>(state.collections)
    for (const remoteRec of snapshot.records) {
      const key = recordMapKey(remoteRec.collection, remoteRec.recordId)
      nextServerRevs[key] = remoteRec.revision
      nextServerBaseBodies[key] = structuredClone(remoteRec.body)
      nextCollections.add(remoteRec.collection)
    }

    state.grantId = snapshot.grantId
    state.role = snapshot.role
    state.subjectId = snapshot.subjectId
    state.cursor = snapshot.cursor
    state.serverRevisions = nextServerRevs
    state.serverBaseBodies = nextServerBaseBodies
    state.collections = Array.from(nextCollections).sort()
    state.conflicts = []
    state.revocationNotice = undefined
    state.lastSyncedAt = Date.now()
    state.lastError = undefined

    const remainingPending = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    state.status = remainingPending.length > 0 ? 'pending' : 'synced'
    await this.saveState(state, previousStatus)

    this.emit({ type: 'snapshot_applied', cursor: snapshot.cursor, recordCount: snapshot.records.length })
    return snapshot
  }

  // ==========================================================================
  // Explicit Conflict Resolution API
  // ==========================================================================

  async resolveConflict(
    conflictId: string,
    resolution: ConflictResolution,
    options: { pushImmediately?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ resolved: ConflictEntry; record: AppRecord | null; pushed: boolean }> {
    const state = await this.getState()
    const index = state.conflicts.findIndex(c => c.conflictId === conflictId)
    if (index < 0) {
      throw new Error(`Conflict "${conflictId}" not found.`)
    }
    const conflict = state.conflicts[index]
    const previousStatus = state.status
    const key = recordMapKey(conflict.collection, conflict.recordId)

    let record: AppRecord | null = null
    let needsPush = false

    if (resolution === 'accept_server') {
      const accepted = structuredClone(conflict.serverBody)
      record = await this.store.put(
        this.partitionId,
        this.installationId,
        conflict.collection,
        conflict.recordId,
        accepted,
      )
      state.serverRevisions[key] = conflict.serverRevision
      state.serverBaseBodies[key] = structuredClone(conflict.serverBody)
    } else if (resolution === 'keep_local') {
      const isObjMerge = isPlainObject(conflict.serverBody) && isPlainObject(conflict.clientPatch)
      const nextBody = isObjMerge
        ? applyRecordUpdate(structuredClone(conflict.serverBody), conflict.clientPatch)
        : structuredClone(conflict.clientPatch)

      record = await this.store.put(
        this.partitionId,
        this.installationId,
        conflict.collection,
        conflict.recordId,
        nextBody,
      )
      state.serverRevisions[key] = conflict.serverRevision
      state.serverBaseBodies[key] = structuredClone(conflict.serverBody)

      const opId = this.createOpId()
      const payload: QueuedSyncOpPayload = stripUndefinedProps(
        isObjMerge
          ? {
              opId,
              op: 'update' as const,
              collection: conflict.collection,
              recordId: conflict.recordId,
              baseRevision: conflict.serverRevision,
              patch: structuredClone(conflict.clientPatch),
              baseValues: extractBaseValues(conflict.serverBody, conflict.clientPatch),
              subjectId: inferSubjectId(undefined, nextBody, state.subjectId),
            }
          : {
              opId,
              op: 'put' as const,
              collection: conflict.collection,
              recordId: conflict.recordId,
              baseRevision: conflict.serverRevision,
              body: structuredClone(nextBody),
              replace: true,
              subjectId: inferSubjectId(undefined, nextBody, state.subjectId),
            },
      )

      await this.store.outbox.enqueue({
        id: payload.opId,
        partitionId: this.partitionId,
        installationId: this.installationId,
        appId: this.appId,
        spaceId: state.spaceId,
        op: payload.op,
        collection: payload.collection,
        recordId: payload.recordId,
        payload,
      })
      needsPush = true
    } else if (resolution && typeof resolution === 'object' && 'merged' in resolution) {
      const mergedInput = resolution.merged
      const isObjMerge = isPlainObject(conflict.serverBody) && isPlainObject(mergedInput)
      const nextBody = isObjMerge
        ? applyRecordUpdate(structuredClone(conflict.serverBody), mergedInput)
        : structuredClone(mergedInput)

      record = await this.store.put(
        this.partitionId,
        this.installationId,
        conflict.collection,
        conflict.recordId,
        nextBody,
      )
      state.serverRevisions[key] = conflict.serverRevision
      state.serverBaseBodies[key] = structuredClone(conflict.serverBody)

      const opId = this.createOpId()
      const payload: QueuedSyncOpPayload = stripUndefinedProps(
        isObjMerge
          ? {
              opId,
              op: 'update' as const,
              collection: conflict.collection,
              recordId: conflict.recordId,
              baseRevision: conflict.serverRevision,
              patch: structuredClone(mergedInput),
              baseValues: extractBaseValues(conflict.serverBody, mergedInput),
              subjectId: inferSubjectId(undefined, nextBody, state.subjectId),
            }
          : {
              opId,
              op: 'put' as const,
              collection: conflict.collection,
              recordId: conflict.recordId,
              baseRevision: conflict.serverRevision,
              body: structuredClone(nextBody),
              replace: true,
              subjectId: inferSubjectId(undefined, nextBody, state.subjectId),
            },
      )

      await this.store.outbox.enqueue({
        id: payload.opId,
        partitionId: this.partitionId,
        installationId: this.installationId,
        appId: this.appId,
        spaceId: state.spaceId,
        op: payload.op,
        collection: payload.collection,
        recordId: payload.recordId,
        payload,
      })
      needsPush = true
    } else {
      throw new Error('Invalid conflict resolution strategy.')
    }

    state.conflicts = state.conflicts.filter(c => c.conflictId !== conflictId)
    const remainingPending = (await this.store.outbox.list(this.partitionId, this.installationId)).filter(
      e => e.status === 'pending',
    )
    state.status =
      state.conflicts.length > 0 ? 'conflict' : remainingPending.length > 0 ? 'pending' : 'synced'
    await this.saveState(state, previousStatus)
    this.emit({ type: 'conflict_resolved', conflictId, resolution })

    let pushed = false
    if (needsPush && options.pushImmediately !== false && this.client && state.spaceId) {
      const pushRes = await this.pushOutbox(options.signal)
      pushed = pushRes.pushed > 0
    }

    return { resolved: conflict, record, pushed }
  }

  // ==========================================================================
  // Server-Authoritative Space Actions -> POST /api/spaces/:id/actions/:name
  // ==========================================================================

  async invokeAction<T = unknown>(
    name: string,
    input: unknown = null,
    options: { opId?: string; expectedRevision?: number; signal?: AbortSignal } = {},
  ): Promise<SpaceActionResponse<T>> {
    const state = await this.getState()
    if (state.mode === 'local' || !state.spaceId || !state.grantId) {
      if (!this.onLocalAction) {
        throw new Error(`Action "${name}" requires a remote DataSpace or local action handler.`)
      }
      const result = (await this.onLocalAction(name, input)) as T
      return {
        spaceId: 'local',
        action: name,
        opId: options.opId ?? this.createOpId(),
        cursor: state.cursor,
        result,
      }
    }
    if (state.status === 'revoked') {
      throw new DataSpaceApiError({
        status: 404,
        code: 'space_revoked',
        message: 'Cannot invoke action on a revoked DataSpace.',
      })
    }

    // Enforce secret scrubbing before any action input leaves local device.
    assertNoSecrets(input, { location: `action:${name}` })

    const client = this.requireClient()
    const opId = options.opId ?? this.createOpId()
    try {
      const response = await client.invokeAction<T>(
        state.spaceId,
        name,
        {
          opId,
          grantId: state.grantId,
          input,
          ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        },
        options.signal,
      )
      if (response.affectedRecords && response.affectedRecords.length > 0) {
        const previousStatus = state.status
        for (const rec of response.affectedRecords) {
          this.trackCollection(state, rec.collection)
          await this.store.put(this.partitionId, this.installationId, rec.collection, rec.recordId, rec.body)
          const key = recordMapKey(rec.collection, rec.recordId)
          state.serverRevisions[key] = rec.revision
          state.serverBaseBodies[key] = structuredClone(rec.body)
        }
        await this.saveState(state, previousStatus)
      }
      return response
    } catch (error) {
      if (error instanceof DataSpaceApiError) {
        if (error.status === 409 && isUniqueKeyConflictPayload(error.body)) {
          const rejected: RejectedOpEntry = {
            opId,
            code: 'unique_key_conflict',
            collection: error.body.collection,
            recordId: error.body.recordId,
            uniqueKey: error.body.uniqueKey,
            existingRecord: error.body.existingRecord ?? null,
            message: error.body.message,
            rejectedAt: Date.now(),
          }
          state.rejectedOps.push(rejected)
          await this.saveState(state)
          this.emit({ type: 'op_rejected', rejected })
        } else if (
          error.status === 404 ||
          error.code === 'space_revoked' ||
          (error.status === 409 && isGrantMismatchPayload(error.body) && error.body.revoked)
        ) {
          await this.handleRevoked(state, error.message)
        } else if (error.status === 401) {
          await this.handleAuth401(error)
        }
      }
      throw error
    }
  }

  // ==========================================================================
  // Full Sync Cycle + SSE `{seq}` Realtime Hints
  // ==========================================================================

  async sync(signal?: AbortSignal): Promise<{
    push: PushOutboxResult
    pull?: PullChangesResult
    status: SyncStatus
  }> {
    const push = await this.pushOutbox(signal)
    if (push.revoked || push.offline || push.deferred) {
      return { push, status: push.status }
    }
    const pull = await this.pullChanges({ signal })
    const status = pull.status
    if (status === 'synced') {
      this.emit({ type: 'synced', cursor: pull.cursor, pushed: push.pushed, pulled: pull.applied })
    }
    return { push, pull, status }
  }

  /**
   * Starts SSE `{seq}` change hint listener using `packages/client-runtime/events.ts`.
   * Incoming hints strictly trigger `pullChanges()` — hints never advance cursors directly.
   */
  async startRealtime(): Promise<void> {
    this.stopRealtime()
    const state = await this.getState()
    if (!this.client || !state.spaceId || !state.grantId || state.status === 'revoked') return

    const spaceId = state.spaceId
    const grantId = state.grantId
    const client = this.client

    const follower = followEvents(
      signal => client.openEvents(spaceId, grantId, signal),
      seq => {
        void this.handleRealtimeHint(seq)
      },
      seq => {
        void this.handleRealtimeHint(seq)
      },
      () => {
        // Disconnection falls back gracefully; next sync or reconnect reconciles via /changes.
      },
    )
    this.realtimeFollower = follower
    void follower.connect()
  }

  private async handleRealtimeHint(seq: number): Promise<void> {
    try {
      const state = await this.getState()
      if (state.status === 'revoked') {
        this.stopRealtime()
        return
      }
      if (seq > state.cursor) {
        await this.pullChanges()
      }
    } catch {
      // Realtime hints are best-effort; explicit sync handles errors cleanly.
    }
  }

  stopRealtime(): void {
    this.realtimeFollower?.disconnect()
    this.realtimeFollower = undefined
  }

  dispose(): void {
    this.stopRealtime()
    this.listeners.clear()
  }

  // ==========================================================================
  // Revocation Cleanup & C12 Auth Lifecycle Coordination
  // ==========================================================================

  private async handleRevoked(state: SyncBindingState, reason: string): Promise<void> {
    this.stopRealtime()
    const previousStatus = state.status
    const spaceId = state.spaceId ?? 'unknown'

    // 1. Purge ALL cached shared records from local AppDataStore.
    const { records } = await listAllInstallationRecords(
      this.store,
      this.partitionId,
      this.installationId,
      state.collections,
    )
    const deleteOps: DbBatchOp[] = records.map(rec => ({
      op: 'delete',
      collection: rec.collection,
      id: rec.id,
    }))
    for (let i = 0; i < deleteOps.length; i += 200) {
      await this.store.batch(this.partitionId, this.installationId, deleteOps.slice(i, i + 200))
    }

    // 2. Clear pending outbox entries so revoked device never retains/replays unauthorized writes.
    await this.store.outbox.clear(this.partitionId, this.installationId)

    // 3. Preserve already-exported local files (e.g. CSV/PDF exports saved locally by user) and note them explicitly!
    const exportedFiles = await this.store.files.list(this.partitionId, this.installationId)

    const notice: RevocationNotice = {
      revokedAt: Date.now(),
      spaceId,
      purgedRecords: records.length,
      localExportsPreserved: true,
      exportedFiles,
      message:
        exportedFiles.length > 0
          ? `Shared space access revoked (${reason}). Purged ${records.length} cached record(s); ${exportedFiles.length} already-exported local file(s) remain on this device.`
          : `Shared space access revoked (${reason}). Purged ${records.length} cached record(s); any already-exported local files remain on this device.`,
    }

    state.status = 'revoked'
    state.grantId = undefined
    state.cursor = 0
    state.serverRevisions = {}
    state.serverBaseBodies = {}
    state.conflicts = []
    state.revocationNotice = notice
    state.lastError = reason

    await this.saveState(state, previousStatus)
    this.emit({ type: 'revoked', notice })
  }

  private async handleAuth401(error: DataSpaceApiError): Promise<void> {
    this.stopRealtime()
    if (!this.lifecycle || !this.accountId) return
    if (error.code === 'session_revoked' || error.code === 'account_deleted') {
      await this.lifecycle.handleAuthError(this.accountId, 401, error.code)
    }
  }

  private requireClient(): DataSpaceClient {
    if (!this.client) {
      throw new Error('DataSpaceClient is not configured on DataSpaceSyncEngine.')
    }
    return this.client
  }

  // ==========================================================================
  // Unified `window.app` SDK Transport Adapter
  // ==========================================================================

  /**
   * Adapts this `DataSpaceSyncEngine` into an `AppSdkTransport` for `createAppSdk(...)`,
   * routing `window.app.db` mutations through offline-first outbox tracking and
   * `window.app.action.invoke` through `POST /api/spaces/:id/actions/:name`.
   */
  createSdkTransport(): AppSdkTransport {
    return {
      call: async <T = unknown>(op: string, ...args: unknown[]): Promise<T> => {
        try {
          switch (op) {
            case 'app.db.get':
              return (await this.get(args[0] as string, args[1] as string)) as T
            case 'app.db.list':
              return (await this.list(args[0] as string, args[1] as DbListOptions | undefined)) as T
            case 'app.db.insert': {
              const collection = args[0] as string
              const id = args.length >= 3 ? (args[1] as string) : defaultId('rec')
              const body = args.length >= 3 ? args[2] : args[1]
              return (await this.insert(collection, id, body)) as T
            }
            case 'app.db.put':
              return (await this.put(args[0] as string, args[1] as string, args[2])) as T
            case 'app.db.update':
              return (await this.update(
                args[0] as string,
                args[1] as string,
                args[2],
                (args[3] as DbUpdateOptions | undefined) ?? {},
              )) as T
            case 'app.db.delete':
              return (await this.delete(args[0] as string, args[1] as string)) as T
            case 'app.db.batch':
              return { results: await this.batch(args[0] as DbBatchOp[]) } as T
            case 'app.files.list':
              return (await this.store.files.list(
                this.partitionId,
                this.installationId,
                args[0] as string | undefined,
              )) as T
            case 'app.files.read':
              return (await this.store.files.read(this.partitionId, this.installationId, args[0] as string)) as T
            case 'app.files.write':
              await this.store.files.write(
                this.partitionId,
                this.installationId,
                args[0] as string,
                args[1] as string,
              )
              return undefined as T
            case 'app.files.remove':
              await this.store.files.remove(this.partitionId, this.installationId, args[0] as string)
              return undefined as T
            case 'app.action.invoke': {
              const actionRes = await this.invokeAction<T>(args[0] as string, args[1])
              return actionRes.result
            }
            case 'app.plugin.invoke':
              if (!this.onPlugin) throw new Error(`Plugin handler not configured for "${String(args[0])}"`)
              return (await this.onPlugin(args[0] as string, args[1])) as T
            default:
              throw new Error(`Unsupported App SDK operation: ${op}`)
          }
        } catch (error) {
          if (error instanceof AppStoreError && (error.code === 'PARTITION_LOCKED' || error.code === 'PARTITION_WIPED')) {
            this.stopRealtime()
          }
          throw error
        }
      },
      subscribe: (collection: string, listener: (event: DbChangeEvent) => void): (() => void) => {
        return this.store.changes.subscribe(this.partitionId, this.installationId, collection, listener)
      },
    }
  }
}

export type OutboxSnapshot = OutboxEntry[]
