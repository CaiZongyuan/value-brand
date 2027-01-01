import type { AppKind, AppManifest } from '../app-sdk/index.ts'

export type SyncStatus =
  | 'local'
  | 'migrating'
  | 'synced'
  | 'pending'
  | 'conflict'
  | 'revoked'
  | 'offline'

export type SpaceMode = 'personal' | 'shared'

export type SpaceRole = 'owner' | 'coach' | 'editor' | 'member' | 'viewer'

export type SpaceOpKind = 'insert' | 'put' | 'update' | 'delete'

export type SpaceChangeKind = 'upsert' | 'delete' | 'revoke_subject'

export type ConflictField = {
  field: string
  baseValue: unknown
  serverValue: unknown
  clientValue: unknown
}

export type ConflictEntry = {
  conflictId: string
  spaceId: string
  installationId: string
  opId: string
  collection: string
  recordId: string
  baseRevision: number
  serverRevision: number
  serverBody: unknown
  clientPatch: unknown
  fields: ConflictField[]
  /** Primary conflicting field name (first entry of `fields`). */
  field: string
  baseValue: unknown
  serverValue: unknown
  clientValue: unknown
  createdAt: number
}

export type ConflictResolution =
  | 'keep_local'
  | 'accept_server'
  | { merged: Record<string, unknown> | unknown }

export type BlockedSecretReason = 'private_field' | 'env_file' | 'embedded_secret'

export type BlockedSecretFinding = {
  location: string
  collection?: string
  recordId?: string
  filePath?: string
  fieldPath: string
  reason: BlockedSecretReason
  pattern: string
  redactedPreview: string
}

export type MigrationPreview = {
  partitionId: string
  installationId: string
  scope: string
  targetMode: SpaceMode
  appId: string
  releaseId: string
  releaseDigest: string
  recordCount: number
  fileCount: number
  totalBytes: number
  collections: string[]
  blockedSecrets: BlockedSecretFinding[]
  canProceed: boolean
  generatedAt: number
}

export type FrozenSeedOp = {
  opId: string
  collection: string
  recordId: string
  body: unknown
  subjectId?: string
  uniqueKey?: string
  uploaded: boolean
  serverRevision?: number
}

export type MigrationCheckpoint = {
  migrationId: string
  partitionId: string
  installationId: string
  scope: string
  appId: string
  releaseId: string
  releaseDigest: string
  targetMode: SpaceMode
  title: string
  uploadRelease: boolean
  releaseUploaded: boolean
  spaceId?: string
  grantId?: string
  status: 'migrating' | 'completed' | 'cancelled'
  seedOps: FrozenSeedOp[]
  createdAt: number
  updatedAt: number
  lastError?: string
}

export type QueuedSyncOpPayload = {
  opId: string
  op: SpaceOpKind
  collection: string
  recordId: string
  baseRevision: number
  body?: unknown
  patch?: unknown
  baseValues?: Record<string, unknown>
  replace?: boolean
  uniqueKey?: string
  subjectId?: string
  postMigration?: boolean
}

export type RejectedOpEntry = {
  opId: string
  code: 'unique_key_conflict' | 'forbidden' | 'invalid_op'
  collection: string
  recordId: string
  uniqueKey?: string
  existingRecord?: SpaceRecordWire | null
  message: string
  rejectedAt: number
}

export type RevocationNotice = {
  revokedAt: number
  spaceId: string
  purgedRecords: number
  localExportsPreserved: boolean
  exportedFiles: string[]
  message: string
}

export type SyncBindingState = {
  mode: 'local' | SpaceMode
  status: SyncStatus
  spaceId?: string
  grantId?: string
  role?: SpaceRole
  subjectId?: string
  cursor: number
  serverRevisions: Record<string, number>
  serverBaseBodies: Record<string, unknown>
  collections: string[]
  conflicts: ConflictEntry[]
  rejectedOps: RejectedOpEntry[]
  blockedSecrets: Array<{
    opId: string
    collection: string
    recordId: string
    findings: BlockedSecretFinding[]
    blockedAt: number
  }>
  revocationNotice?: RevocationNotice
  lastSyncedAt?: number
  lastError?: string
}

// ============================================================================
// Rust DataSpace HTTP Wire Types
// ============================================================================

/** POST /api/apps/releases */
export type PublishReleaseRequest = {
  appId: string
  releaseId: string
  version: number
  sdkVersion: number
  reactRuntimeVersion?: string
  contentDigest: string
  title: string
  kind: AppKind
  entry: string
  compiledHtml: string
  manifest: AppManifest
}

export type ReleaseWire = PublishReleaseRequest & {
  publishedBy?: string
  createdAt: number
}

/** POST /api/spaces */
export type CreateSpaceRequest = {
  appId: string
  releaseId: string
  releaseDigest: string
  mode: SpaceMode
  title: string
  mergeableFields?: Record<string, string[]>
  idempotencyKey?: string
}

export type SpaceMemberWire = {
  userId: string
  role: SpaceRole
  subjectId?: string
  grantId: string
  joinedSeq: number
  revoked: boolean
  joinedAt: number
}

export type SpaceDescriptor = {
  spaceId: string
  appId: string
  releaseId: string
  releaseDigest: string
  mode: SpaceMode
  title: string
  ownerId: string
  grantId: string
  role: SpaceRole
  subjectId?: string
  joinedSeq: number
  cursor: number
  mergeableFields?: Record<string, string[]>
  createdAt: number
  updatedAt: number
}

/** GET /api/spaces */
export type ListSpacesResponse = {
  spaces: SpaceDescriptor[]
}

/** POST /api/spaces/:id/invites */
export type CreateInviteRequest = {
  inviteeUserId: string
  role: SpaceRole
  subjectId?: string
  expiresAt?: number
}

export type SpaceInviteWire = {
  inviteId: string
  spaceId: string
  inviterUserId: string
  inviteeUserId: string
  role: SpaceRole
  subjectId?: string
  status: 'pending' | 'accepted' | 'revoked'
  createdAt: number
  expiresAt?: number
}

/** POST /api/spaces/invites/:id/accept */
export type AcceptInviteRequest = {
  deviceId?: string
}

export type AcceptInviteResponse = {
  spaceId: string
  appId: string
  releaseId: string
  releaseDigest: string
  mode: SpaceMode
  title: string
  grantId: string
  role: SpaceRole
  subjectId?: string
  joinedSeq: number
  cursor: number
}

/** POST /api/spaces/:id/members/:userId/revoke */
export type RevokeMemberRequest = {
  reason?: string
}

export type RevokeMemberResponse = {
  spaceId: string
  userId: string
  revoked: true
  revokedAt: number
}

/** POST /api/spaces/:id/ops */
export type SpaceOpWire = {
  opId: string
  op: SpaceOpKind
  collection: string
  recordId: string
  baseRevision: number
  body?: unknown
  patch?: unknown
  baseValues?: Record<string, unknown>
  replace?: boolean
  uniqueKey?: string
  subjectId?: string
}

export type SubmitOpsRequest = {
  grantId: string
  ops: SpaceOpWire[]
}

export type AppliedOpReceipt = {
  opId: string
  collection: string
  recordId: string
  status: 'applied' | 'replayed' | 'deleted'
  revision: number
  seq: number
  body?: unknown
  subjectId?: string
  uniqueKey?: string
  merged?: boolean
}

export type SubmitOpsResponse = {
  spaceId: string
  grantId: string
  cursor: number
  results: AppliedOpReceipt[]
}

/** GET /api/spaces/:id/snapshot */
export type SpaceRecordWire<T = unknown> = {
  collection: string
  recordId: string
  body: T
  revision: number
  subjectId?: string
  uniqueKey?: string
  createdAt: number
  updatedAt: number
}

export type SpaceSnapshotResponse = {
  spaceId: string
  appId: string
  releaseId: string
  releaseDigest: string
  grantId: string
  role: SpaceRole
  subjectId?: string
  joinedSeq: number
  cursor: number
  records: SpaceRecordWire[]
}

/** GET /api/spaces/:id/changes */
export type SpaceChangeEventWire = {
  seq: number
  kind: SpaceChangeKind
  collection: string
  recordId: string
  revision: number
  body?: unknown
  subjectId?: string
  uniqueKey?: string
  updatedAt: number
  actorId?: string
}

export type SpaceChangesResponse = {
  spaceId: string
  grantId: string
  cursor: number
  hasMore: boolean
  changes: SpaceChangeEventWire[]
}

/** POST /api/spaces/:id/actions/:name */
export type SpaceActionRequest = {
  opId: string
  grantId: string
  input: unknown
  expectedRevision?: number
}

export type SpaceActionResponse<T = unknown> = {
  spaceId: string
  action: string
  opId: string
  replayed?: boolean
  cursor: number
  result: T
  affectedRecords?: SpaceRecordWire[]
}

// ============================================================================
// Structured Error Payloads
// ============================================================================

export type FieldMergeConflictPayload = {
  code: 'field_merge_conflict'
  opId: string
  collection: string
  recordId: string
  serverRevision: number
  serverBody: unknown
  conflicts: ConflictField[]
  message?: string
}

export type UniqueKeyConflictPayload = {
  code: 'unique_key_conflict'
  opId: string
  collection: string
  recordId: string
  uniqueKey: string
  existingRecord?: SpaceRecordWire | null
  message: string
}

export type GrantMismatchPayload = {
  code: 'grant_mismatch_or_revoked'
  revoked?: boolean
  snapshotRequired?: boolean
  currentGrantId?: string
  message: string
}

export type SnapshotRequiredPayload = {
  code: 'snapshot_required'
  reason?: string
  joinedSeq?: number
  latestSeq?: number
  message: string
}

export type DataSpaceErrorCode =
  | 'field_merge_conflict'
  | 'unique_key_conflict'
  | 'grant_mismatch_or_revoked'
  | 'snapshot_required'
  | 'idempotency_conflict'
  | 'space_revoked'
  | 'not_found'
  | 'forbidden'
  | 'unauthorized'
  | 'session_revoked'
  | 'account_deleted'
  | 'bad_request'
  | 'network_error'
  | 'server_error'
  | 'unknown_error'

export class DataSpaceApiError extends Error {
  readonly status: number
  readonly code: DataSpaceErrorCode
  readonly body: unknown
  readonly isNetworkError: boolean

  constructor(options: {
    status: number
    code: DataSpaceErrorCode
    message: string
    body?: unknown
    isNetworkError?: boolean
    cause?: unknown
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'DataSpaceApiError'
    this.status = options.status
    this.code = options.code
    this.body = options.body
    this.isNetworkError = Boolean(options.isNetworkError)
  }
}

export function isFieldMergeConflictPayload(value: unknown): value is FieldMergeConflictPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).code === 'field_merge_conflict' &&
      Array.isArray((value as Record<string, unknown>).conflicts),
  )
}

export function isUniqueKeyConflictPayload(value: unknown): value is UniqueKeyConflictPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).code === 'unique_key_conflict' &&
      typeof (value as Record<string, unknown>).uniqueKey === 'string',
  )
}

export function isGrantMismatchPayload(value: unknown): value is GrantMismatchPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).code === 'grant_mismatch_or_revoked',
  )
}

export function isSnapshotRequiredPayload(value: unknown): value is SnapshotRequiredPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).code === 'snapshot_required',
  )
}

// ============================================================================
// Shared Persistence Key Helpers
// ============================================================================

export function syncStateMetaKey(partitionId: string, installationId: string): string {
  return `app-sync:state:${partitionId}:${installationId}`
}

export function migrationCheckpointMetaKey(partitionId: string, installationId: string): string {
  return `app-sync:migration:${partitionId}:${installationId}`
}

export function recordMapKey(collection: string, recordId: string): string {
  return `${collection}\0${recordId}`
}

// ============================================================================
// DataSpace HTTP Client
// ============================================================================

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type DataSpaceHttpClientOptions = {
  baseUrl?: string
  fetch?: FetchLike
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>
  userId?: string
}

export interface DataSpaceClient {
  publishRelease(req: PublishReleaseRequest, signal?: AbortSignal): Promise<ReleaseWire>
  getRelease(releaseId: string, signal?: AbortSignal): Promise<ReleaseWire | null>
  createSpace(req: CreateSpaceRequest, signal?: AbortSignal): Promise<SpaceDescriptor>
  listSpaces(signal?: AbortSignal): Promise<ListSpacesResponse>
  createInvite(spaceId: string, req: CreateInviteRequest, signal?: AbortSignal): Promise<SpaceInviteWire>
  acceptInvite(inviteId: string, req?: AcceptInviteRequest, signal?: AbortSignal): Promise<AcceptInviteResponse>
  revokeMember(spaceId: string, userId: string, req?: RevokeMemberRequest, signal?: AbortSignal): Promise<RevokeMemberResponse>
  submitOps(spaceId: string, req: SubmitOpsRequest, signal?: AbortSignal): Promise<SubmitOpsResponse>
  getSnapshot(spaceId: string, grantId?: string, signal?: AbortSignal): Promise<SpaceSnapshotResponse>
  getChanges(
    spaceId: string,
    params: { after: number; grantId: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<SpaceChangesResponse>
  invokeAction<T = unknown>(
    spaceId: string,
    name: string,
    req: SpaceActionRequest,
    signal?: AbortSignal,
  ): Promise<SpaceActionResponse<T>>
  openEvents(spaceId: string, grantId: string, signal: AbortSignal): Promise<Response>
}

export class DataSpaceHttpClient implements DataSpaceClient {
  private readonly baseUrl: string
  private readonly fetchFn: FetchLike
  private readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>
  private readonly userId?: string

  constructor(options: DataSpaceHttpClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.getHeaders = options.getHeaders
    this.userId = options.userId
  }

  private async buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const base: Record<string, string> = {
      Accept: 'application/json',
    }
    if (this.userId) base['X-Expected-User'] = this.userId
    if (this.getHeaders) {
      const dynamic = await this.getHeaders()
      Object.assign(base, dynamic)
    }
    if (extra) Object.assign(base, extra)
    return base
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`
  }

  private async requestJson<T>(
    method: string,
    path: string,
    options: { body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const headers = await this.buildHeaders(
      options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    )
    let response: Response
    try {
      response = await this.fetchFn(this.url(path), {
        method,
        headers,
        cache: 'no-store',
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      throw new DataSpaceApiError({
        status: 0,
        code: 'network_error',
        message: error instanceof Error ? error.message : 'Network request failed',
        isNetworkError: true,
        cause: error,
      })
    }

    const text = await response.text()
    let parsed: unknown = undefined
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { message: text }
      }
    }

    if (!response.ok) {
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
      const rawCode = typeof obj.code === 'string' ? (obj.code as DataSpaceErrorCode) : undefined
      const defaultCode: DataSpaceErrorCode =
        response.status === 404
          ? 'not_found'
          : response.status === 403
            ? 'forbidden'
            : response.status === 401
              ? 'unauthorized'
              : response.status >= 500
                ? 'server_error'
                : 'bad_request'
      const message =
        typeof obj.message === 'string' && obj.message.trim()
          ? obj.message
          : `DataSpace HTTP ${response.status} (${rawCode ?? defaultCode})`
      throw new DataSpaceApiError({
        status: response.status,
        code: rawCode ?? defaultCode,
        message,
        body: parsed,
        isNetworkError: response.status >= 500,
      })
    }

    return parsed as T
  }

  publishRelease(req: PublishReleaseRequest, signal?: AbortSignal): Promise<ReleaseWire> {
    return this.requestJson<ReleaseWire>('POST', '/api/apps/releases', { body: req, signal })
  }

  async getRelease(releaseId: string, signal?: AbortSignal): Promise<ReleaseWire | null> {
    try {
      return await this.requestJson<ReleaseWire>(
        'GET',
        `/api/apps/releases/${encodeURIComponent(releaseId)}`,
        { signal },
      )
    } catch (error) {
      if (error instanceof DataSpaceApiError && error.status === 404) return null
      throw error
    }
  }

  createSpace(req: CreateSpaceRequest, signal?: AbortSignal): Promise<SpaceDescriptor> {
    return this.requestJson<SpaceDescriptor>('POST', '/api/spaces', { body: req, signal })
  }

  listSpaces(signal?: AbortSignal): Promise<ListSpacesResponse> {
    return this.requestJson<ListSpacesResponse>('GET', '/api/spaces', { signal })
  }

  createInvite(spaceId: string, req: CreateInviteRequest, signal?: AbortSignal): Promise<SpaceInviteWire> {
    return this.requestJson<SpaceInviteWire>(
      'POST',
      `/api/spaces/${encodeURIComponent(spaceId)}/invites`,
      { body: req, signal },
    )
  }

  acceptInvite(
    inviteId: string,
    req: AcceptInviteRequest = {},
    signal?: AbortSignal,
  ): Promise<AcceptInviteResponse> {
    return this.requestJson<AcceptInviteResponse>(
      'POST',
      `/api/spaces/invites/${encodeURIComponent(inviteId)}/accept`,
      { body: req, signal },
    )
  }

  revokeMember(
    spaceId: string,
    userId: string,
    req: RevokeMemberRequest = {},
    signal?: AbortSignal,
  ): Promise<RevokeMemberResponse> {
    return this.requestJson<RevokeMemberResponse>(
      'POST',
      `/api/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}/revoke`,
      { body: req, signal },
    )
  }

  submitOps(spaceId: string, req: SubmitOpsRequest, signal?: AbortSignal): Promise<SubmitOpsResponse> {
    return this.requestJson<SubmitOpsResponse>(
      'POST',
      `/api/spaces/${encodeURIComponent(spaceId)}/ops`,
      { body: req, signal },
    )
  }

  getSnapshot(spaceId: string, grantId?: string, signal?: AbortSignal): Promise<SpaceSnapshotResponse> {
    const query = grantId ? `?grantId=${encodeURIComponent(grantId)}` : ''
    return this.requestJson<SpaceSnapshotResponse>(
      'GET',
      `/api/spaces/${encodeURIComponent(spaceId)}/snapshot${query}`,
      { signal },
    )
  }

  getChanges(
    spaceId: string,
    params: { after: number; grantId: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<SpaceChangesResponse> {
    const search = new URLSearchParams({
      after: String(params.after),
      grantId: params.grantId,
    })
    if (params.limit !== undefined) search.set('limit', String(params.limit))
    return this.requestJson<SpaceChangesResponse>(
      'GET',
      `/api/spaces/${encodeURIComponent(spaceId)}/changes?${search.toString()}`,
      { signal },
    )
  }

  invokeAction<T = unknown>(
    spaceId: string,
    name: string,
    req: SpaceActionRequest,
    signal?: AbortSignal,
  ): Promise<SpaceActionResponse<T>> {
    return this.requestJson<SpaceActionResponse<T>>(
      'POST',
      `/api/spaces/${encodeURIComponent(spaceId)}/actions/${encodeURIComponent(name)}`,
      { body: req, signal },
    )
  }

  async openEvents(spaceId: string, grantId: string, signal: AbortSignal): Promise<Response> {
    const headers = await this.buildHeaders({ Accept: 'text/event-stream' })
    const query = new URLSearchParams({ grantId }).toString()
    return this.fetchFn(
      this.url(`/api/spaces/${encodeURIComponent(spaceId)}/events?${query}`),
      {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal,
      },
    )
  }
}
