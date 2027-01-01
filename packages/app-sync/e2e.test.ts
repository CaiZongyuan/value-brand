import { webcrypto } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import {
  applyRecordUpdate,
  computeContentDigest,
  createAppSdk,
  isPlainObject,
} from '../app-sdk/index.ts'
import {
  accountPartitionId,
  personalPartitionId,
  StateLifecycleManager,
  WebAppDataStore,
} from '../app-runtime/index.ts'
import { tryZeroBuildWebProject } from '../light-apps/projects/compiler.html.ts'
import { parseProject } from '../light-apps/projects/validate.ts'
import {
  assertNoSecrets,
  createAccountingAppManifest,
  createAccountingAppProject,
  createPilatesAppManifest,
  createPilatesTrainingAppProject,
  DataSpaceApiError,
  DataSpaceHttpClient,
  DataSpaceSyncEngine,
  forkSharedToLocal,
  getMigrationCheckpoint,
  previewPromotion,
  promoteToRemote,
  resumePromotion,
  scanValueForSecrets,
  SecretScrubError,
  type CreateInviteRequest,
  type CreateSpaceRequest,
  type PublishReleaseRequest,
  type ReleaseWire,
  type SpaceActionRequest,
  type SpaceChangeEventWire,
  type SpaceDescriptor,
  type SpaceInviteWire,
  type SpaceMemberWire,
  type SpaceOpWire,
  type SpaceRecordWire,
  type SpaceRole,
  type SubmitOpsRequest,
} from './index.ts'

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    vi.stubGlobal('crypto', webcrypto)
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ============================================================================
// Persistent Mock IndexedDB (Supports Genuine App Kill & Cold Reopen Tests)
// ============================================================================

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
  return { databases, open }
}

// ============================================================================
// In-Memory Mock Rust DataSpace Server (Exact HTTP + SSE Wire Protocol)
// ============================================================================

type ServerRecord = SpaceRecordWire & { deleted?: boolean }

type ServerChangeLogEntry = SpaceChangeEventWire & {
  /** When set (for `revoke_subject`), delivered strictly to the member whose `subjectId` matches. */
  targetSubjectId?: string
}

type IdempotentReceipt = {
  payloadHash: string
  response: unknown
  status: number
}

type ServerSpace = {
  spaceId: string
  appId: string
  releaseId: string
  releaseDigest: string
  mode: 'personal' | 'shared'
  title: string
  ownerId: string
  mergeableFields?: Record<string, string[]>
  seq: number
  minAvailableSeq: number
  createdAt: number
  updatedAt: number
  members: Map<string, SpaceMemberWire>
  /** Maps collection\0recordId -> ServerRecord */
  records: Map<string, ServerRecord>
  /** Maps uniqueKey -> collection\0recordId */
  uniqueKeys: Map<string, string>
  changes: ServerChangeLogEntry[]
  receipts: Map<string, IdempotentReceipt>
  sseListeners: Set<{ userId: string; grantId: string; push: (seq: number) => void; close: () => void }>
}

type FaultContext = {
  method: string
  path: string
  userId: string
  body?: unknown
}

type FaultDecision = 'network_before' | 'network_after_commit' | null

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.hasOwn(objB, k) || !deepEqual(objA[k], objB[k])) return false
  }
  return true
}

class MockDataSpaceServer {
  private readonly releases = new Map<string, ReleaseWire>()
  private readonly spaces = new Map<string, ServerSpace>()
  private readonly spaceByIdempotency = new Map<string, string>()
  private readonly invites = new Map<string, SpaceInviteWire>()
  private idSeq = 0
  private faultInjector: ((ctx: FaultContext) => FaultDecision) | null = null
  readonly requestLog: Array<{ method: string; path: string; userId: string; rawBody: string }> = []

  private nextId(prefix: string): string {
    return `${prefix}_${++this.idSeq}`
  }

  setFaultInjector(fn: ((ctx: FaultContext) => FaultDecision) | null): void {
    this.faultInjector = fn
  }

  getSpaceRaw(spaceId: string): ServerSpace | undefined {
    return this.spaces.get(spaceId)
  }

  createClient(userId: string): DataSpaceHttpClient {
    return new DataSpaceHttpClient({
      baseUrl: 'https://dataspace.test',
      userId,
      fetch: (input, init) => this.handleFetch(userId, input, init),
    })
  }

  private jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  private isAdminRole(role: SpaceRole): boolean {
    return role === 'owner' || role === 'coach'
  }

  private canMemberSeeRecord(member: SpaceMemberWire, record: { collection: string; subjectId?: string }): boolean {
    if (this.isAdminRole(member.role)) return true
    // Public studio slot schedule is readable by all active members.
    if (record.collection === 'slots') return true
    if (!member.subjectId) return true
    return record.subjectId === member.subjectId
  }

  private authorizeMember(
    space: ServerSpace,
    userId: string,
    grantId?: string,
  ): { ok: true; member: SpaceMemberWire } | { ok: false; response: Response } {
    const member = space.members.get(userId)
    if (!member || member.revoked) {
      return {
        ok: false,
        response: this.jsonResponse(404, {
          code: 'space_revoked',
          message: `Access to space "${space.spaceId}" is revoked or not found.`,
        }),
      }
    }
    if (grantId !== undefined && member.grantId !== grantId) {
      return {
        ok: false,
        response: this.jsonResponse(409, {
          code: 'grant_mismatch_or_revoked',
          revoked: false,
          snapshotRequired: true,
          message: `Stale grantId "${grantId}"; active grant has rotated.`,
        }),
      }
    }
    return { ok: true, member }
  }

  private emitSseSeq(space: ServerSpace): void {
    for (const sub of space.sseListeners) {
      const member = space.members.get(sub.userId)
      if (!member || member.revoked || member.grantId !== sub.grantId) {
        sub.close()
        space.sseListeners.delete(sub)
        continue
      }
      sub.push(space.seq)
    }
  }

  private async handleFetch(
    userId: string,
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsedUrl = new URL(rawUrl)
    const path = parsedUrl.pathname
    const method = (init.method ?? 'GET').toUpperCase()
    const rawBody = typeof init.body === 'string' ? init.body : ''
    let parsedBody: unknown = undefined
    if (rawBody) {
      parsedBody = JSON.parse(rawBody)
    }

    this.requestLog.push({ method, path, userId, rawBody })

    const fault = this.faultInjector?.({ method, path, userId, body: parsedBody }) ?? null
    if (fault === 'network_before') {
      throw new TypeError('Simulated network outage (before request reached server)')
    }

    const response = await this.dispatch(userId, method, path, parsedUrl.searchParams, parsedBody, init.signal ?? undefined)

    if (fault === 'network_after_commit') {
      throw new TypeError('Simulated network outage (after server committed)')
    }
    return response
  }

  private async dispatch(
    userId: string,
    method: string,
    path: string,
    query: URLSearchParams,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    // POST /api/apps/releases
    if (method === 'POST' && path === '/api/apps/releases') {
      const req = body as PublishReleaseRequest
      const computed = await computeContentDigest(req.compiledHtml)
      if (computed !== req.contentDigest) {
        return this.jsonResponse(400, { code: 'bad_request', message: 'Release contentDigest mismatch' })
      }
      const existing = this.releases.get(req.releaseId)
      if (existing) return this.jsonResponse(200, existing)
      const wire: ReleaseWire = { ...structuredClone(req), publishedBy: userId, createdAt: Date.now() }
      this.releases.set(req.releaseId, wire)
      return this.jsonResponse(201, wire)
    }

    // GET /api/apps/releases/:id
    const releaseMatch = /^\/api\/apps\/releases\/([^/]+)$/.exec(path)
    if (method === 'GET' && releaseMatch) {
      const releaseId = decodeURIComponent(releaseMatch[1])
      const release = this.releases.get(releaseId)
      if (!release) return this.jsonResponse(404, { code: 'not_found', message: 'Release not found' })
      return this.jsonResponse(200, release)
    }

    // POST /api/spaces
    if (method === 'POST' && path === '/api/spaces') {
      const req = body as CreateSpaceRequest
      if (req.idempotencyKey) {
        const existingSpaceId = this.spaceByIdempotency.get(`${userId}:${req.idempotencyKey}`)
        if (existingSpaceId) {
          const existing = this.spaces.get(existingSpaceId)!
          const owner = existing.members.get(userId)!
          return this.jsonResponse(200, this.toDescriptor(existing, owner))
        }
      }
      const now = Date.now()
      const spaceId = this.nextId('space')
      const grantId = this.nextId('grant')
      const ownerMember: SpaceMemberWire = {
        userId,
        role: 'owner',
        grantId,
        joinedSeq: 0,
        revoked: false,
        joinedAt: now,
      }
      const space: ServerSpace = {
        spaceId,
        appId: req.appId,
        releaseId: req.releaseId,
        releaseDigest: req.releaseDigest,
        mode: req.mode,
        title: req.title,
        ownerId: userId,
        mergeableFields: req.mergeableFields ? structuredClone(req.mergeableFields) : undefined,
        seq: 0,
        minAvailableSeq: 0,
        createdAt: now,
        updatedAt: now,
        members: new Map([[userId, ownerMember]]),
        records: new Map(),
        uniqueKeys: new Map(),
        changes: [],
        receipts: new Map(),
        sseListeners: new Set(),
      }
      this.spaces.set(spaceId, space)
      if (req.idempotencyKey) {
        this.spaceByIdempotency.set(`${userId}:${req.idempotencyKey}`, spaceId)
      }
      return this.jsonResponse(201, this.toDescriptor(space, ownerMember))
    }

    // GET /api/spaces
    if (method === 'GET' && path === '/api/spaces') {
      const list: SpaceDescriptor[] = []
      for (const space of this.spaces.values()) {
        const member = space.members.get(userId)
        if (member && !member.revoked) {
          list.push(this.toDescriptor(space, member))
        }
      }
      return this.jsonResponse(200, { spaces: list })
    }

    // POST /api/spaces/invites/:inviteId/accept
    const acceptMatch = /^\/api\/spaces\/invites\/([^/]+)\/accept$/.exec(path)
    if (method === 'POST' && acceptMatch) {
      const inviteId = decodeURIComponent(acceptMatch[1])
      const invite = this.invites.get(inviteId)
      if (!invite || invite.status !== 'pending') {
        return this.jsonResponse(404, { code: 'not_found', message: 'Invite not found or already used' })
      }
      if (invite.inviteeUserId !== userId) {
        return this.jsonResponse(403, { code: 'forbidden', message: 'Invite belongs to another user' })
      }
      const space = this.spaces.get(invite.spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })

      invite.status = 'accepted'
      const grantId = this.nextId('grant')
      const joinedSeq = space.seq
      const member: SpaceMemberWire = {
        userId,
        role: invite.role,
        subjectId: invite.subjectId,
        grantId,
        joinedSeq,
        revoked: false,
        joinedAt: Date.now(),
      }
      space.members.set(userId, member)

      return this.jsonResponse(200, {
        spaceId: space.spaceId,
        appId: space.appId,
        releaseId: space.releaseId,
        releaseDigest: space.releaseDigest,
        mode: space.mode,
        title: space.title,
        grantId,
        role: member.role,
        subjectId: member.subjectId,
        joinedSeq,
        cursor: space.seq,
      })
    }

    // POST /api/spaces/:id/invites
    const inviteCreateMatch = /^\/api\/spaces\/([^/]+)\/invites$/.exec(path)
    if (method === 'POST' && inviteCreateMatch) {
      const spaceId = decodeURIComponent(inviteCreateMatch[1])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const auth = this.authorizeMember(space, userId)
      if (!auth.ok) return auth.response
      if (!this.isAdminRole(auth.member.role)) {
        return this.jsonResponse(403, { code: 'forbidden', message: 'Only owner or coach can invite members' })
      }
      const req = body as CreateInviteRequest
      const inviteId = this.nextId('inv')
      const invite: SpaceInviteWire = {
        inviteId,
        spaceId,
        inviterUserId: userId,
        inviteeUserId: req.inviteeUserId,
        role: req.role,
        subjectId: req.subjectId,
        status: 'pending',
        createdAt: Date.now(),
        expiresAt: req.expiresAt,
      }
      this.invites.set(inviteId, invite)
      return this.jsonResponse(201, invite)
    }

    // POST /api/spaces/:id/members/:targetUserId/revoke
    const revokeMatch = /^\/api\/spaces\/([^/]+)\/members\/([^/]+)\/revoke$/.exec(path)
    if (method === 'POST' && revokeMatch) {
      const spaceId = decodeURIComponent(revokeMatch[1])
      const targetUserId = decodeURIComponent(revokeMatch[2])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const auth = this.authorizeMember(space, userId)
      if (!auth.ok) return auth.response
      if (!this.isAdminRole(auth.member.role)) {
        return this.jsonResponse(403, { code: 'forbidden', message: 'Only owner or coach can revoke members' })
      }
      const target = space.members.get(targetUserId)
      if (!target) return this.jsonResponse(404, { code: 'not_found', message: 'Member not found' })
      target.revoked = true
      target.grantId = `revoked_${this.nextId('grant')}`
      // Close any active SSE connections for the revoked member.
      for (const sub of space.sseListeners) {
        if (sub.userId === targetUserId) {
          sub.close()
          space.sseListeners.delete(sub)
        }
      }
      return this.jsonResponse(200, {
        spaceId,
        userId: targetUserId,
        revoked: true,
        revokedAt: Date.now(),
      })
    }

    // GET /api/spaces/:id/snapshot
    const snapMatch = /^\/api\/spaces\/([^/]+)\/snapshot$/.exec(path)
    if (method === 'GET' && snapMatch) {
      const spaceId = decodeURIComponent(snapMatch[1])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const grantId = query.get('grantId') ?? undefined
      const auth = this.authorizeMember(space, userId, grantId)
      if (!auth.ok) return auth.response

      const visible: SpaceRecordWire[] = []
      for (const rec of space.records.values()) {
        if (rec.deleted) continue
        if (!this.canMemberSeeRecord(auth.member, rec)) continue
        visible.push(structuredClone(rec))
      }
      return this.jsonResponse(200, {
        spaceId: space.spaceId,
        appId: space.appId,
        releaseId: space.releaseId,
        releaseDigest: space.releaseDigest,
        grantId: auth.member.grantId,
        role: auth.member.role,
        subjectId: auth.member.subjectId,
        joinedSeq: auth.member.joinedSeq,
        cursor: space.seq,
        records: visible,
      })
    }

    // GET /api/spaces/:id/changes
    const changesMatch = /^\/api\/spaces\/([^/]+)\/changes$/.exec(path)
    if (method === 'GET' && changesMatch) {
      const spaceId = decodeURIComponent(changesMatch[1])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const grantId = query.get('grantId') ?? ''
      const after = Number(query.get('after') ?? '0')
      const limit = Math.max(1, Math.min(Number(query.get('limit') ?? '200'), 500))
      const auth = this.authorizeMember(space, userId, grantId)
      if (!auth.ok) return auth.response

      // Require atomic snapshot replace when client cursor precedes member's joinedSeq or compacted floor!
      if (after < auth.member.joinedSeq || after < space.minAvailableSeq) {
        return this.jsonResponse(409, {
          code: 'snapshot_required',
          reason: after < auth.member.joinedSeq ? 'cursor_before_joined_seq' : 'history_compacted',
          joinedSeq: auth.member.joinedSeq,
          latestSeq: space.seq,
          message: `Cursor ${after} is older than joinedSeq ${auth.member.joinedSeq}; snapshot resync required.`,
        })
      }

      const relevant: SpaceChangeEventWire[] = []
      for (const ch of space.changes) {
        if (ch.seq <= after) continue
        if (ch.kind === 'revoke_subject') {
          if (!this.isAdminRole(auth.member.role) && auth.member.subjectId && ch.targetSubjectId === auth.member.subjectId) {
            const { targetSubjectId: _ignored, ...wire } = ch
            relevant.push(structuredClone(wire))
          }
          continue
        }
        if (this.canMemberSeeRecord(auth.member, { collection: ch.collection, subjectId: ch.subjectId })) {
          const { targetSubjectId: _ignored, ...wire } = ch
          relevant.push(structuredClone(wire))
        }
      }

      const page = relevant.slice(0, limit)
      const hasMore = relevant.length > limit
      const nextCursor = hasMore ? page[page.length - 1].seq : space.seq

      return this.jsonResponse(200, {
        spaceId: space.spaceId,
        grantId: auth.member.grantId,
        cursor: nextCursor,
        hasMore,
        changes: page,
      })
    }

    // GET /api/spaces/:id/events (SSE `{seq}` stream)
    const eventsMatch = /^\/api\/spaces\/([^/]+)\/events$/.exec(path)
    if (method === 'GET' && eventsMatch) {
      const spaceId = decodeURIComponent(eventsMatch[1])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const grantId = query.get('grantId') ?? ''
      const auth = this.authorizeMember(space, userId, grantId)
      if (!auth.ok) return auth.response

      const encoder = new TextEncoder()
      let entry!: { userId: string; grantId: string; push: (seq: number) => void; close: () => void }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false
          const close = () => {
            if (closed) return
            closed = true
            try {
              controller.close()
            } catch {
              // ignore already closed
            }
          }
          const push = (seq: number) => {
            if (closed) return
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ seq })}\n\n`))
            } catch {
              close()
            }
          }
          entry = { userId, grantId, push, close }
          space.sseListeners.add(entry)
          push(space.seq)
          signal?.addEventListener(
            'abort',
            () => {
              space.sseListeners.delete(entry)
              close()
            },
            { once: true },
          )
        },
        cancel() {
          space.sseListeners.delete(entry)
        },
      })

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }

    // POST /api/spaces/:id/ops
    const opsMatch = /^\/api\/spaces\/([^/]+)\/ops$/.exec(path)
    if (method === 'POST' && opsMatch) {
      const spaceId = decodeURIComponent(opsMatch[1])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const req = body as SubmitOpsRequest
      const auth = this.authorizeMember(space, userId, req.grantId)
      if (!auth.ok) return auth.response

      const results = []
      for (const op of req.ops) {
        const outcome = this.applyOp(space, auth.member, op)
        if (!outcome.ok) return outcome.response
        results.push(outcome.receipt)
      }
      this.emitSseSeq(space)
      return this.jsonResponse(200, {
        spaceId: space.spaceId,
        grantId: auth.member.grantId,
        cursor: space.seq,
        results,
      })
    }

    // POST /api/spaces/:id/actions/:name
    const actionMatch = /^\/api\/spaces\/([^/]+)\/actions\/([^/]+)$/.exec(path)
    if (method === 'POST' && actionMatch) {
      const spaceId = decodeURIComponent(actionMatch[1])
      const actionName = decodeURIComponent(actionMatch[2])
      const space = this.spaces.get(spaceId)
      if (!space) return this.jsonResponse(404, { code: 'not_found', message: 'Space not found' })
      const req = body as SpaceActionRequest
      const auth = this.authorizeMember(space, userId, req.grantId)
      if (!auth.ok) return auth.response

      const receiptKey = `action:${userId}:${actionName}:${req.opId}`
      const payloadHash = JSON.stringify(req.input)
      const prevReceipt = space.receipts.get(receiptKey)
      if (prevReceipt) {
        if (prevReceipt.payloadHash !== payloadHash) {
          return this.jsonResponse(409, { code: 'idempotency_conflict', message: 'Action opId reused with different input' })
        }
        return this.jsonResponse(prevReceipt.status, prevReceipt.response)
      }

      if (actionName === 'book_slot') {
        const input = (req.input ?? {}) as { slotId?: string; subjectId?: string; note?: string }
        const slotId = input.slotId
        if (!slotId) return this.jsonResponse(400, { code: 'bad_request', message: 'slotId is required' })
        const subjectId = this.isAdminRole(auth.member.role)
          ? (input.subjectId ?? auth.member.userId)
          : (auth.member.subjectId ?? auth.member.userId)
        if (!this.isAdminRole(auth.member.role) && input.subjectId && input.subjectId !== auth.member.subjectId) {
          return this.jsonResponse(403, { code: 'forbidden', message: 'Cannot book slot for another trainee' })
        }

        const uniqueKey = `slot:${slotId}`
        const bookingId = `booking_${slotId}_${subjectId}`
        const existingHolderKey = space.uniqueKeys.get(uniqueKey)
        if (existingHolderKey) {
          const holder = space.records.get(existingHolderKey)
          // Never leak another trainee's private booking record to the losing caller!
          const visibleExisting =
            holder && this.canMemberSeeRecord(auth.member, holder) ? structuredClone(holder) : null
          const conflictBody = {
            code: 'unique_key_conflict',
            opId: req.opId,
            collection: 'bookings',
            recordId: bookingId,
            uniqueKey,
            existingRecord: visibleExisting,
            message: `Slot "${slotId}" is already booked.`,
          }
          space.receipts.set(receiptKey, { payloadHash, status: 409, response: conflictBody })
          return this.jsonResponse(409, conflictBody)
        }

        const now = Date.now()
        const bookingKey = `bookings\0${bookingId}`
        const bookingRec: ServerRecord = {
          collection: 'bookings',
          recordId: bookingId,
          body: {
            slotId,
            subjectId,
            status: 'confirmed',
            note: input.note ?? '',
          },
          revision: 1,
          subjectId,
          uniqueKey,
          createdAt: now,
          updatedAt: now,
        }
        space.records.set(bookingKey, bookingRec)
        space.uniqueKeys.set(uniqueKey, bookingKey)
        space.changes.push({
          seq: ++space.seq,
          kind: 'upsert',
          collection: 'bookings',
          recordId: bookingId,
          revision: 1,
          body: structuredClone(bookingRec.body),
          subjectId,
          uniqueKey,
          updatedAt: now,
          actorId: userId,
        })

        // Also update public `slots` record status to 'booked' (without leaking trainee PII!).
        const affectedRecords: SpaceRecordWire[] = [structuredClone(bookingRec)]
        const slotKey = `slots\0${slotId}`
        const existingSlot = space.records.get(slotKey)
        if (existingSlot && isPlainObject(existingSlot.body)) {
          existingSlot.body = { ...existingSlot.body, status: 'booked' }
          existingSlot.revision += 1
          existingSlot.updatedAt = now
          space.changes.push({
            seq: ++space.seq,
            kind: 'upsert',
            collection: 'slots',
            recordId: slotId,
            revision: existingSlot.revision,
            body: structuredClone(existingSlot.body),
            updatedAt: now,
            actorId: userId,
          })
          affectedRecords.push(structuredClone(existingSlot))
        }

        this.emitSseSeq(space)
        const okBody = {
          spaceId: space.spaceId,
          action: actionName,
          opId: req.opId,
          cursor: space.seq,
          result: { bookingId, slotId, subjectId, uniqueKey, status: 'confirmed' },
          affectedRecords,
        }
        space.receipts.set(receiptKey, { payloadHash, status: 200, response: okBody })
        return this.jsonResponse(200, okBody)
      }

      return this.jsonResponse(404, { code: 'not_found', message: `Unknown action "${actionName}"` })
    }

    return this.jsonResponse(404, { code: 'not_found', message: `Route not found: ${method} ${path}` })
  }

  private applyOp(
    space: ServerSpace,
    member: SpaceMemberWire,
    op: SpaceOpWire,
  ):
    | { ok: true; receipt: Record<string, unknown> }
    | { ok: false; response: Response } {
    const receiptKey = `op:${member.userId}:${op.opId}`
    const payloadHash = JSON.stringify({
      op: op.op,
      collection: op.collection,
      recordId: op.recordId,
      body: op.body,
      patch: op.patch,
      subjectId: op.subjectId,
      uniqueKey: op.uniqueKey,
    })

    // 1. Idempotent opId receipt replay (and mismatch rejection proving frozen manifest safety!)
    const prev = space.receipts.get(receiptKey)
    if (prev) {
      if (prev.payloadHash !== payloadHash) {
        return {
          ok: false,
          response: this.jsonResponse(409, {
            code: 'idempotency_conflict',
            opId: op.opId,
            message: `opId "${op.opId}" was already committed with a different payload!`,
          }),
        }
      }
      const replayed = { ...(prev.response as Record<string, unknown>), status: 'replayed' }
      return { ok: true, receipt: replayed }
    }

    const key = `${op.collection}\0${op.recordId}`
    const existing = space.records.get(key)
    const liveExisting = existing && !existing.deleted ? existing : undefined

    // 2. Subject-scoped ACL checks
    if (!this.isAdminRole(member.role)) {
      if (member.role === 'viewer') {
        return { ok: false, response: this.jsonResponse(403, { code: 'forbidden', message: 'Viewer cannot write' }) }
      }
      if (op.collection === 'slots') {
        return { ok: false, response: this.jsonResponse(403, { code: 'forbidden', message: 'Only coach can edit slots directly' }) }
      }
      const targetSubject =
        op.subjectId ??
        (isPlainObject(op.body) && typeof op.body.subjectId === 'string' ? op.body.subjectId : undefined) ??
        (isPlainObject(op.patch) && typeof op.patch.subjectId === 'string' ? op.patch.subjectId : undefined) ??
        liveExisting?.subjectId ??
        member.subjectId
      if (member.subjectId && targetSubject !== member.subjectId) {
        return {
          ok: false,
          response: this.jsonResponse(403, {
            code: 'forbidden',
            message: `Member "${member.userId}" (subject=${member.subjectId}) cannot access subject "${targetSubject}".`,
          }),
        }
      }
      if (liveExisting && member.subjectId && liveExisting.subjectId && liveExisting.subjectId !== member.subjectId) {
        return {
          ok: false,
          response: this.jsonResponse(403, {
            code: 'forbidden',
            message: `Record belongs to another subject.`,
          }),
        }
      }
    }

    // 3. uniqueKey constraint enforcement
    if (op.uniqueKey && op.op !== 'delete') {
      const holderKey = space.uniqueKeys.get(op.uniqueKey)
      if (holderKey && holderKey !== key) {
        const holder = space.records.get(holderKey)
        const visibleHolder = holder && this.canMemberSeeRecord(member, holder) ? structuredClone(holder) : null
        return {
          ok: false,
          response: this.jsonResponse(409, {
            code: 'unique_key_conflict',
            opId: op.opId,
            collection: op.collection,
            recordId: op.recordId,
            uniqueKey: op.uniqueKey,
            existingRecord: visibleHolder,
            message: `Unique key "${op.uniqueKey}" is already claimed.`,
          }),
        }
      }
    }

    const now = Date.now()

    // 4. DELETE op
    if (op.op === 'delete') {
      if (!liveExisting) {
        const receipt = {
          opId: op.opId,
          collection: op.collection,
          recordId: op.recordId,
          status: 'deleted',
          revision: existing?.revision ?? 0,
          seq: space.seq,
        }
        space.receipts.set(receiptKey, { payloadHash, status: 200, response: receipt })
        return { ok: true, receipt }
      }
      if (liveExisting.uniqueKey) space.uniqueKeys.delete(liveExisting.uniqueKey)
      liveExisting.deleted = true
      liveExisting.revision += 1
      liveExisting.updatedAt = now
      space.changes.push({
        seq: ++space.seq,
        kind: 'delete',
        collection: op.collection,
        recordId: op.recordId,
        revision: liveExisting.revision,
        subjectId: liveExisting.subjectId,
        updatedAt: now,
        actorId: member.userId,
      })
      const receipt = {
        opId: op.opId,
        collection: op.collection,
        recordId: op.recordId,
        status: 'deleted',
        revision: liveExisting.revision,
        seq: space.seq,
      }
      space.receipts.set(receiptKey, { payloadHash, status: 200, response: receipt })
      return { ok: true, receipt }
    }

    // 5. INSERT / PUT / UPDATE with 3-way field-level merge!
    const oldSubjectId = liveExisting?.subjectId
    let nextBody: unknown
    let merged = false
    const currentRev = liveExisting?.revision ?? 0

    if (op.op === 'insert' || (op.op === 'put' && !liveExisting)) {
      if (liveExisting && op.baseRevision !== currentRev) {
        return {
          ok: false,
          response: this.jsonResponse(409, {
            code: 'field_merge_conflict',
            opId: op.opId,
            collection: op.collection,
            recordId: op.recordId,
            serverRevision: currentRev,
            serverBody: structuredClone(liveExisting.body),
            conflicts: [{ field: '*', baseValue: undefined, serverValue: liveExisting.body, clientValue: op.body }],
            message: 'Record already exists at newer revision.',
          }),
        }
      }
      nextBody = structuredClone(op.body)
    } else if (op.op === 'put' && liveExisting) {
      if (op.baseRevision !== currentRev) {
        return {
          ok: false,
          response: this.jsonResponse(409, {
            code: 'field_merge_conflict',
            opId: op.opId,
            collection: op.collection,
            recordId: op.recordId,
            serverRevision: currentRev,
            serverBody: structuredClone(liveExisting.body),
            conflicts: [{ field: '*', baseValue: undefined, serverValue: liveExisting.body, clientValue: op.body }],
            message: 'Full replacement conflicts with newer server revision.',
          }),
        }
      }
      nextBody = structuredClone(op.body)
    } else {
      // op === 'update'
      if (!liveExisting) {
        return {
          ok: false,
          response: this.jsonResponse(404, { code: 'not_found', message: `Record ${op.collection}/${op.recordId} not found` }),
        }
      }
      if (op.baseRevision === currentRev) {
        nextBody = applyRecordUpdate(structuredClone(liveExisting.body), op.patch, { replace: op.replace })
      } else if (
        op.baseRevision < currentRev &&
        !op.replace &&
        isPlainObject(liveExisting.body) &&
        isPlainObject(op.patch) &&
        op.baseValues &&
        isPlainObject(op.baseValues)
      ) {
        // 3-Way Field-Level Merge using `baseValues`!
        const allowedMergeable = space.mergeableFields?.[op.collection]
        const conflicts = []
        const mergedObj: Record<string, unknown> = structuredClone(liveExisting.body)

        for (const [field, clientVal] of Object.entries(op.patch)) {
          const serverVal = mergedObj[field]
          const baseVal = op.baseValues[field]
          if (deepEqual(serverVal, clientVal)) {
            continue // Converged to identical value
          }
          const isFieldMergeable = !allowedMergeable || allowedMergeable.includes(field)
          if (isFieldMergeable && deepEqual(serverVal, baseVal)) {
            mergedObj[field] = structuredClone(clientVal)
            merged = true
          } else {
            conflicts.push({
              field,
              baseValue: structuredClone(baseVal),
              serverValue: structuredClone(serverVal),
              clientValue: structuredClone(clientVal),
            })
          }
        }

        if (conflicts.length > 0) {
          return {
            ok: false,
            response: this.jsonResponse(409, {
              code: 'field_merge_conflict',
              opId: op.opId,
              collection: op.collection,
              recordId: op.recordId,
              serverRevision: currentRev,
              serverBody: structuredClone(liveExisting.body),
              conflicts,
              message: `Field merge conflict on ${conflicts.map(c => c.field).join(', ')}`,
            }),
          }
        }
        nextBody = mergedObj
      } else {
        return {
          ok: false,
          response: this.jsonResponse(409, {
            code: 'field_merge_conflict',
            opId: op.opId,
            collection: op.collection,
            recordId: op.recordId,
            serverRevision: currentRev,
            serverBody: structuredClone(liveExisting.body),
            conflicts: [{ field: '*', baseValue: op.baseValues, serverValue: liveExisting.body, clientValue: op.patch }],
            message: `Revision mismatch: baseRevision=${op.baseRevision}, serverRevision=${currentRev}`,
          }),
        }
      }
    }

    const nextSubjectId =
      (isPlainObject(nextBody) && typeof nextBody.subjectId === 'string' ? nextBody.subjectId : undefined) ??
      op.subjectId ??
      oldSubjectId ??
      (!this.isAdminRole(member.role) ? member.subjectId : undefined)

    const nextUniqueKey = op.uniqueKey ?? liveExisting?.uniqueKey
    const nextRec: ServerRecord = {
      collection: op.collection,
      recordId: op.recordId,
      body: structuredClone(nextBody),
      revision: currentRev + 1,
      ...(nextSubjectId ? { subjectId: nextSubjectId } : {}),
      ...(nextUniqueKey ? { uniqueKey: nextUniqueKey } : {}),
      createdAt: liveExisting?.createdAt ?? now,
      updatedAt: now,
      deleted: false,
    }

    space.records.set(key, nextRec)
    if (nextUniqueKey) space.uniqueKeys.set(nextUniqueKey, key)

    // Reassignment Dual-Event: when coach changes a record's `subjectId` from `oldSubjectId` -> `nextSubjectId`,
    // emit `revoke_subject` targeted to `oldSubjectId` so old trainee deletes ghost cache immediately!
    if (oldSubjectId && nextSubjectId && oldSubjectId !== nextSubjectId) {
      space.changes.push({
        seq: ++space.seq,
        kind: 'revoke_subject',
        collection: op.collection,
        recordId: op.recordId,
        revision: nextRec.revision,
        subjectId: oldSubjectId,
        targetSubjectId: oldSubjectId,
        updatedAt: now,
        actorId: member.userId,
      })
    }

    space.changes.push({
      seq: ++space.seq,
      kind: 'upsert',
      collection: op.collection,
      recordId: op.recordId,
      revision: nextRec.revision,
      body: structuredClone(nextRec.body),
      subjectId: nextRec.subjectId,
      uniqueKey: nextRec.uniqueKey,
      updatedAt: now,
      actorId: member.userId,
    })

    const receipt = {
      opId: op.opId,
      collection: op.collection,
      recordId: op.recordId,
      status: 'applied',
      revision: nextRec.revision,
      seq: space.seq,
      body: structuredClone(nextRec.body),
      ...(nextRec.subjectId ? { subjectId: nextRec.subjectId } : {}),
      ...(nextRec.uniqueKey ? { uniqueKey: nextRec.uniqueKey } : {}),
      ...(merged ? { merged: true } : {}),
    }
    space.receipts.set(receiptKey, { payloadHash, status: 200, response: receipt })
    return { ok: true, receipt }
  }

  private toDescriptor(space: ServerSpace, member: SpaceMemberWire): SpaceDescriptor {
    return {
      spaceId: space.spaceId,
      appId: space.appId,
      releaseId: space.releaseId,
      releaseDigest: space.releaseDigest,
      mode: space.mode,
      title: space.title,
      ownerId: space.ownerId,
      grantId: member.grantId,
      role: member.role,
      subjectId: member.subjectId,
      joinedSeq: member.joinedSeq,
      cursor: space.seq,
      mergeableFields: space.mergeableFields ? structuredClone(space.mergeableFields) : undefined,
      createdAt: space.createdAt,
      updatedAt: space.updatedAt,
    }
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('Built-in Reference Hero App Templates (L1 Accounting & L2 Pilates)', () => {
  test('Hero App A (Accounting) passes parseProject, L1 zero-build HTML validation, and manifest SHA-256 verification', async () => {
    const project = createAccountingAppProject()
    const parsed = parseProject(project)
    expect(parsed.kind).toBe('web')
    expect(parsed.entry).toBe('index.html')

    const zeroBuild = tryZeroBuildWebProject(parsed)
    expect(zeroBuild.fallback).toBe(false)
    if (zeroBuild.fallback) throw new Error('Expected L1 zero-build fast path')
    expect(zeroBuild.html).toContain('window.app.db')

    const manifest = await createAccountingAppManifest(zeroBuild.html)
    expect(manifest.kind).toBe('web')
    expect(manifest.contentDigest).toBe(await computeContentDigest(zeroBuild.html))
    expect(manifest.dataSchema?.transactions).toBeDefined()
    expect(manifest.mergeableFields?.transactions).toContain('amountCents')
  })

  test('Hero App B (Pilates Studio) passes parseProject and declares book_slot action & subject-scoped schemas', async () => {
    const project = createPilatesTrainingAppProject()
    const parsed = parseProject(project)
    expect(parsed.kind).toBe('react')
    expect(parsed.entry).toBe('src/main.tsx')
    expect(parsed.files['src/App.tsx']).toContain("window.app.action.invoke<BookSlotResult>('book_slot'")
    expect(parsed.files['src/App.tsx']).toContain('window.app.db')

    const compiledPlaceholder = '<!doctype html><html><body><div id="root">Pilates Studio</div></body></html>'
    const manifest = await createPilatesAppManifest(compiledPlaceholder)
    expect(manifest.kind).toBe('react')
    expect(manifest.actions?.book_slot).toBeDefined()
    expect(manifest.dataSchema?.plans?.fields?.subjectId?.required).toBe(true)
    expect(manifest.dataSchema?.checkins?.fields?.subjectId?.required).toBe(true)
    expect(manifest.mergeableFields?.checkins).toEqual(expect.arrayContaining(['durationMin', 'notes']))
  })
})

describe('Secret & Credential Scrubber Enforcement', () => {
  test('blocks Bearer tokens, sk- keys, PEM PRIVATE KEYs, .env paths, passwords, and private fields while allowing clean app records', () => {
    const dirtyPayloads: Array<[string, unknown]> = [
      ['Bearer header', { note: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' }],
      ['sk- key', { note: 'Accidentally pasted sk-live-1234567890abcdef12345' }],
      ['PEM private key', { text: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----' }],
      ['.env field key', { '.env.local': 'PORT=3000' }],
      ['.env path string', { path: 'config/.env.production' }],
      ['password field', { nested: [{ password: 'hunter2' }] }],
      ['apiKey field', { api_key: 'abc123' }],
      ['refreshToken field', { refreshToken: 'tok_xyz' }],
      ['inline password=', { note: 'db password=supersecretvalue' }],
      ['plugin grants', { pluginGrants: ['fs:write'] }],
    ]

    for (const [label, payload] of dirtyPayloads) {
      const findings = scanValueForSecrets(payload, { collection: 'test', recordId: label })
      expect(findings.length, `Expected secret finding for ${label}`).toBeGreaterThan(0)
      expect(() => assertNoSecrets(payload)).toThrow(SecretScrubError)
      // Verify findings redact raw secret values
      for (const finding of findings) {
        expect(finding.redactedPreview).not.toContain('eyJhbGciOiJIUzI1NiJ9')
        expect(finding.redactedPreview).not.toContain('1234567890abcdef12345')
      }
    }

    // Clean accounting & pilates records pass with zero findings!
    const cleanAccounting = {
      note: 'Monthly groceries & coffee',
      amountCents: 12450,
      type: 'expense',
      category: 'food',
      date: '2027-01-05',
      month: '2027-01',
    }
    const cleanPilates = {
      subjectId: 't1',
      planId: 'plan-1',
      date: '2027-01-05',
      durationMin: 50,
      notes: 'Great reformer stability today',
      rpe: 7,
      completed: true,
    }
    expect(scanValueForSecrets(cleanAccounting)).toEqual([])
    expect(scanValueForSecrets(cleanPilates)).toEqual([])
    expect(() => assertNoSecrets(cleanAccounting)).not.toThrow()
    expect(() => assertNoSecrets(cleanPilates)).not.toThrow()
  })

  test('previewPromotion flags secrets and promoteToRemote refuses to upload before creating any space', async () => {
    const server = new MockDataSpaceServer()
    const store = new WebAppDataStore({ backend: 'memory' })
    const part = personalPartitionId('dev-sec')
    await store.partitions.register({ partitionId: part, ownership: 'device' })

    const project = createAccountingAppProject()
    const built = tryZeroBuildWebProject(project)
    if (built.fallback) throw new Error('Expected L1 zero-build')
    const manifest = await createAccountingAppManifest(built.html)
    await store.releases.put({
      releaseId: manifest.releaseId,
      appId: manifest.appId,
      version: manifest.version,
      sdkVersion: manifest.sdkVersion,
      contentDigest: manifest.contentDigest,
      compiledHtml: built.html,
      manifest,
      createdAt: Date.now(),
    })
    await store.installations.put({
      installationId: 'inst-sec',
      appId: manifest.appId,
      releaseId: manifest.releaseId,
      scope: part,
      partitionId: part,
      ownership: 'device',
      installedAt: Date.now(),
      updatedAt: Date.now(),
      state: 'installed',
    })

    await store.insert(part, 'inst-sec', 'transactions', 'tx-clean', { note: 'Tea', amountCents: 1500 })
    await store.insert(part, 'inst-sec', 'transactions', 'tx-secret', {
      note: 'OpenAI key sk-proj-abcdef1234567890secret',
      amountCents: 2000,
    })

    const preview = await previewPromotion(store, part, 'inst-sec', part, { targetMode: 'personal' })
    expect(preview.recordCount).toBe(2)
    expect(preview.blockedSecrets).toHaveLength(1)
    expect(preview.blockedSecrets[0].recordId).toBe('tx-secret')
    expect(preview.canProceed).toBe(false)

    const client = server.createClient('user-a')
    await expect(
      promoteToRemote({
        store,
        client,
        partitionId: part,
        installationId: 'inst-sec',
        scope: part,
        targetMode: 'personal',
      }),
    ).rejects.toThrow(SecretScrubError)

    // ZERO HTTP calls were made to the server!
    expect(server.requestLog).toHaveLength(0)
  })
})

describe('Hero Scenario A: User A Offline Accounting + App Kill/Reopen + Interrupted Migration + 2-Device Personal Sync', () => {
  test('full end-to-end journey: offline install -> CRUD -> kill/reopen -> interrupted offline edit promotion -> Device 2 pull -> secret scrubbing', async () => {
    installMockIndexedDb()
    const server = new MockDataSpaceServer()
    const userAClient = server.createClient('user-a')

    // 1. Install L1 HTML Accounting app completely offline on Device 1 (no network!)
    const dev1DbName = 'vb-app-data-dev1'
    let dev1Store = new WebAppDataStore({ backend: 'indexeddb', dbName: dev1DbName })
    const dev1Part = personalPartitionId('device-1')
    await dev1Store.partitions.register({ partitionId: dev1Part, ownership: 'device' })

    const accountingProject = createAccountingAppProject({ title: 'User A Monthly Ledger' })
    const zeroBuild = tryZeroBuildWebProject(accountingProject)
    expect(zeroBuild.fallback).toBe(false)
    if (zeroBuild.fallback) throw new Error('Expected L1 zero-build')
    const manifest = await createAccountingAppManifest(zeroBuild.html, { title: 'User A Monthly Ledger' })

    await dev1Store.releases.put({
      releaseId: manifest.releaseId,
      appId: manifest.appId,
      version: manifest.version,
      sdkVersion: manifest.sdkVersion,
      contentDigest: manifest.contentDigest,
      compiledHtml: zeroBuild.html,
      manifest,
      createdAt: Date.now(),
    })
    await dev1Store.installations.put({
      installationId: 'acct-dev1',
      appId: manifest.appId,
      releaseId: manifest.releaseId,
      scope: dev1Part,
      partitionId: dev1Part,
      ownership: 'device',
      installedAt: Date.now(),
      updatedAt: Date.now(),
      state: 'installed',
    })

    let dev1Engine = new DataSpaceSyncEngine({
      store: dev1Store,
      partitionId: dev1Part,
      installationId: 'acct-dev1',
      appId: manifest.appId,
    })
    const { app: dev1App } = createAppSdk(dev1Engine.createSdkTransport(), {
      appId: manifest.appId,
      releaseId: manifest.releaseId,
      installationId: 'acct-dev1',
    })

    // 2. Offline CRUD via window.app.db (zero server calls!)
    await dev1App.db.insert('transactions', 'tx-1', {
      note: 'Groceries',
      amountCents: 3500,
      type: 'expense',
      category: 'food',
      date: '2027-01-03',
      month: '2027-01',
    })
    await dev1App.db.insert('transactions', 'tx-2', {
      note: 'Subway pass',
      amountCents: 6000,
      type: 'expense',
      category: 'transport',
      date: '2027-01-04',
      month: '2027-01',
    })
    await dev1App.db.insert('transactions', 'tx-temp', {
      note: 'Mistake entry',
      amountCents: 999,
      type: 'expense',
      category: 'other',
      date: '2027-01-04',
      month: '2027-01',
    })
    await dev1App.db.update('transactions', 'tx-2', { amountCents: 6200 })
    await dev1App.db.delete('transactions', 'tx-temp')
    await dev1App.files.write('exports/accounting-2027-01.csv', 'id,amount\ntx-1,35.00\ntx-2,62.00')
    expect(server.requestLog).toHaveLength(0)

    // 3. Simulate APP KILL & COLD REOPEN (new WebAppDataStore + new DataSpaceSyncEngine reading same IndexedDB!)
    dev1Engine.dispose()
    dev1Store = new WebAppDataStore({ backend: 'indexeddb', dbName: dev1DbName })
    dev1Engine = new DataSpaceSyncEngine({
      store: dev1Store,
      partitionId: dev1Part,
      installationId: 'acct-dev1',
      appId: manifest.appId,
      client: userAClient,
    })

    const afterReopen = await dev1Engine.list('transactions')
    expect(afterReopen.items.map(r => r.id)).toEqual(['tx-1', 'tx-2'])
    expect((await dev1Engine.get<{ amountCents: number }>('transactions', 'tx-2'))?.body.amountCents).toBe(6200)
    expect(await dev1Store.files.read(dev1Part, 'acct-dev1', 'exports/accounting-2027-01.csv')).toContain('tx-1,35.00')
    expect(await dev1Engine.getStatus()).toBe('local')

    // 4. Explicit user-confirmable promotion preview
    const preview = await previewPromotion(dev1Store, dev1Part, 'acct-dev1', dev1Part, { targetMode: 'personal' })
    expect(preview.recordCount).toBe(2)
    expect(preview.fileCount).toBe(1)
    expect(preview.totalBytes).toBeGreaterThan(100)
    expect(preview.releaseDigest).toBe(manifest.contentDigest)
    expect(preview.blockedSecrets).toEqual([])
    expect(preview.targetMode).toBe('personal')
    expect(preview.canProceed).toBe(true)

    // 5. Promote to Personal Sync WITH INTERRUPTED OFFLINE EDIT TRAP!
    // Server commits seed op #1 (tx-1), then drops network BEFORE client receives response!
    let opsAttempts = 0
    server.setFaultInjector(ctx => {
      if (ctx.method === 'POST' && ctx.path.endsWith('/ops')) {
        opsAttempts++
        if (opsAttempts === 1) return 'network_after_commit'
      }
      return null
    })

    const firstAttempt = await promoteToRemote({
      store: dev1Store,
      client: userAClient,
      partitionId: dev1Part,
      installationId: 'acct-dev1',
      scope: dev1Part,
      targetMode: 'personal',
      uploadRelease: true,
      migrationId: 'mig-acct-1',
    })

    expect(firstAttempt.status).toBe('migrating')
    if (firstAttempt.status !== 'migrating') throw new Error('Expected migrating checkpoint')
    expect(firstAttempt.resumable).toBe(true)
    expect(firstAttempt.checkpoint.spaceId).toBeTruthy()
    expect(firstAttempt.checkpoint.seedOps.map(s => s.opId)).toEqual([
      'migrate:mig-acct-1:tx-1',
      'migrate:mig-acct-1:tx-2',
    ])
    expect(await dev1Engine.getStatus()).toBe('migrating')

    // While server is unreachable mid-migration, local installation remains 100% usable!
    // User A edits tx-1 (which ALREADY committed on server with frozen payload!) AND adds brand-new tx-3!
    await dev1Engine.update('transactions', 'tx-1', { note: 'Groceries + Fruit', amountCents: 4900 })
    await dev1Engine.insert('transactions', 'tx-3', {
      note: 'Bookshop',
      amountCents: 8800,
      type: 'expense',
      category: 'shopping',
      date: '2027-01-05',
      month: '2027-01',
    })

    // Outbox MUST defer flushing until frozen seed batch completes!
    const deferredPush = await dev1Engine.pushOutbox()
    expect(deferredPush.status).toBe('migrating')
    expect(deferredPush.deferred).toBe(true)
    expect(deferredPush.pushed).toBe(0)

    // Verify post-snapshot edits queued strictly with baseRevision=1 (for seeded tx-1) and baseRevision=0 (for new tx-3)!
    const queuedMidMigration = await dev1Store.outbox.list(dev1Part, 'acct-dev1')
    expect(queuedMidMigration).toHaveLength(2)
    expect((queuedMidMigration[0].payload as { baseRevision: number }).baseRevision).toBe(1)
    expect((queuedMidMigration[1].payload as { baseRevision: number }).baseRevision).toBe(0)

    // Network restores -> resume promotion using frozen manifest!
    // Frozen seed op migrate:mig-acct-1:tx-1 replays idempotently (ZERO 409 wedge!),
    // tx-2 seeds cleanly, then post-snapshot outbox ops flush AFTER seed batch!
    server.setFaultInjector(null)
    const resumed = await resumePromotion({
      store: dev1Store,
      client: userAClient,
      partitionId: dev1Part,
      installationId: 'acct-dev1',
      scope: dev1Part,
    })

    expect(resumed.status).toBe('synced')
    if (resumed.status !== 'synced') throw new Error('Expected synced result after resume')
    expect(resumed.seededCount).toBe(2)
    expect(resumed.postSnapshotFlushedCount).toBe(2)
    expect((await getMigrationCheckpoint(dev1Store, dev1Part, 'acct-dev1'))?.status).toBe('completed')

    // 6. Device 2 joins User A's Personal Sync -> pulls EXACT same release digest & all 3 records!
    const dev2Store = new WebAppDataStore({ backend: 'memory' })
    const dev2Part = accountPartitionId('https://dataspace.test', 'inst1', 'user-a')
    await dev2Store.partitions.register({ partitionId: dev2Part, ownership: 'account', accountId: 'user-a' })

    const dev2Engine = new DataSpaceSyncEngine({
      store: dev2Store,
      partitionId: dev2Part,
      installationId: 'acct-dev2',
      appId: manifest.appId,
      client: userAClient,
    })
    const { spaces } = await userAClient.listSpaces()
    expect(spaces).toHaveLength(1)

    const { release: dev2Release, snapshot: dev2Snap } = await dev2Engine.joinSpace(spaces[0])
    expect(dev2Release?.contentDigest).toBe(manifest.contentDigest)
    expect(dev2Snap.records).toHaveLength(3)
    expect((await dev2Engine.get<{ note: string; amountCents: number }>('transactions', 'tx-1'))?.body).toMatchObject({
      note: 'Groceries + Fruit',
      amountCents: 4900,
    })
    expect((await dev2Engine.get<{ amountCents: number }>('transactions', 'tx-2'))?.body.amountCents).toBe(6200)
    expect((await dev2Engine.get<{ note: string }>('transactions', 'tx-3'))?.body.note).toBe('Bookshop')

    // 7. Secret scrubber blocks accidental API key record while clean offline edits sync cleanly!
    await dev1Engine.insert('transactions', 'tx-leak', {
      note: 'API key backup sk-live-9999888877776666abcd',
      amountCents: 100,
      type: 'expense',
      category: 'other',
      date: '2027-01-06',
      month: '2027-01',
    })
    await dev1Engine.update('transactions', 'tx-2', { note: 'Subway pass (Jan renewed)', amountCents: 6500 })

    const syncAfterSecret = await dev1Engine.sync()
    expect(syncAfterSecret.push.blockedSecrets).toHaveLength(1)
    expect(syncAfterSecret.push.blockedSecrets[0].recordId).toBe('tx-leak')
    expect(syncAfterSecret.push.pushed).toBe(1) // Clean tx-2 edit STILL synced cleanly!
    expect(syncAfterSecret.status).toBe('synced')

    // Verify secret string NEVER appeared in ANY HTTP request to the server!
    const leakedOnWire = server.requestLog.some(req => req.rawBody.includes('sk-live-9999888877776666abcd'))
    expect(leakedOnWire).toBe(false)

    // Device 2 pulls clean edit and NEVER receives the blocked secret record!
    await dev2Engine.pullChanges()
    expect((await dev2Engine.get<{ note: string; amountCents: number }>('transactions', 'tx-2'))?.body).toMatchObject({
      note: 'Subway pass (Jan renewed)',
      amountCents: 6500,
    })
    expect(await dev2Engine.get('transactions', 'tx-leak')).toBeNull()

    dev1Engine.dispose()
    dev2Engine.dispose()
  })
})

describe('Hero Scenario B: Pilates Coach + Trainee 1 (2 Devices) + Trainee 2 Shared DataSpace E2E', () => {
  test('strict subject isolation, SSE pull, disjoint 3-way merge, same-field conflict & resolution, unique_key booking race, reassignment revoke_subject, local fork, member revoke & re-invite snapshot resync', async () => {
    const server = new MockDataSpaceServer()
    const coachClient = server.createClient('coach')
    const t1Client = server.createClient('trainee-1')
    const t2Client = server.createClient('trainee-2')

    // 1. Coach publishes L2 Pilates release & creates Shared DataSpace
    const pilatesProject = createPilatesTrainingAppProject()
    expect(parseProject(pilatesProject).kind).toBe('react')
    const compiledHtml = '<!doctype html><html><body><div id="root">Pilates Coach Studio</div></body></html>'
    const pilatesManifest = await createPilatesAppManifest(compiledHtml)

    const published = await coachClient.publishRelease({
      appId: pilatesManifest.appId,
      releaseId: pilatesManifest.releaseId,
      version: pilatesManifest.version,
      sdkVersion: pilatesManifest.sdkVersion,
      reactRuntimeVersion: pilatesManifest.reactRuntimeVersion,
      contentDigest: pilatesManifest.contentDigest,
      title: pilatesManifest.title,
      kind: pilatesManifest.kind,
      entry: pilatesManifest.entry,
      compiledHtml,
      manifest: pilatesManifest,
    })
    expect(published.contentDigest).toBe(pilatesManifest.contentDigest)

    const space = await coachClient.createSpace({
      appId: pilatesManifest.appId,
      releaseId: pilatesManifest.releaseId,
      releaseDigest: pilatesManifest.contentDigest,
      mode: 'shared',
      title: 'Morning Reformer Studio',
      mergeableFields: pilatesManifest.mergeableFields,
    })

    // Helper to create an isolated device store + sync engine for an actor
    const makeDevice = async (userId: string, deviceTag: string, client: DataSpaceHttpClient) => {
      const store = new WebAppDataStore({ backend: 'memory' })
      const partitionId = accountPartitionId('https://dataspace.test', 'inst1', `${userId}-${deviceTag}`)
      await store.partitions.register({ partitionId, ownership: 'account', accountId: userId })
      const installationId = `pilates_${userId}_${deviceTag}`
      const engine = new DataSpaceSyncEngine({
        store,
        partitionId,
        installationId,
        appId: pilatesManifest.appId,
        client,
      })
      return { store, partitionId, installationId, engine }
    }

    const coachDev = await makeDevice('coach', 'mac', coachClient)
    await coachDev.engine.joinSpace(space)

    // 2. Coach invites Trainee 1 (subjectId='t1') & Trainee 2 (subjectId='t2'); both accept!
    const inv1 = await coachClient.createInvite(space.spaceId, {
      inviteeUserId: 'trainee-1',
      role: 'member',
      subjectId: 't1',
    })
    const inv2 = await coachClient.createInvite(space.spaceId, {
      inviteeUserId: 'trainee-2',
      role: 'member',
      subjectId: 't2',
    })

    const t1Dev1 = await makeDevice('trainee-1', 'phone', t1Client)
    const t1Dev2 = await makeDevice('trainee-1', 'tablet', t1Client)
    const t2Dev = await makeDevice('trainee-2', 'phone', t2Client)

    const t1Accepted = await t1Dev1.engine.acceptInvite(inv1.inviteId)
    const t2Accepted = await t2Dev.engine.acceptInvite(inv2.inviteId)
    expect(t1Accepted.invite.subjectId).toBe('t1')
    expect(t2Accepted.invite.subjectId).toBe('t2')
    expect(t1Accepted.release?.contentDigest).toBe(pilatesManifest.contentDigest)

    // Trainee 1's second device joins the same space using Trainee 1's active grant!
    await t1Dev2.engine.joinSpace({
      spaceId: space.spaceId,
      appId: pilatesManifest.appId,
      releaseId: pilatesManifest.releaseId,
      releaseDigest: pilatesManifest.contentDigest,
      mode: 'shared',
      grantId: t1Accepted.invite.grantId,
      role: 'member',
      subjectId: 't1',
    })

    // Start SSE `{seq}` realtime listener on t1Dev2!
    await t1Dev2.engine.startRealtime()

    // 3. Coach authors subject-scoped plans + open studio booking slot; Trainees log subject-scoped check-ins
    await coachDev.engine.insert('plans', 'plan-t1', {
      subjectId: 't1',
      title: 'Core Stability A',
      focus: 'Reformer Core',
      durationMin: 45,
      notes: 'Focus on pelvic alignment',
      coachId: 'coach',
      status: 'active',
    })
    await coachDev.engine.insert('plans', 'plan-t2', {
      subjectId: 't2',
      title: 'Posture & Spine B',
      focus: 'Cadillac Mobility',
      durationMin: 50,
      notes: 'Gentle thoracic extension',
      coachId: 'coach',
      status: 'active',
    })
    await coachDev.engine.insert('slots', 'slot-mon-10', {
      slotId: 'slot-mon-10',
      date: '2027-01-06',
      startTime: '10:00',
      title: 'Private Reformer 10:00',
      coachId: 'coach',
      status: 'open',
    })
    await coachDev.engine.sync()

    await t1Dev1.engine.pullChanges()
    await t2Dev.engine.pullChanges()

    await t1Dev1.engine.insert('checkins', 'chk-t1', {
      subjectId: 't1',
      planId: 'plan-t1',
      date: '2027-01-05',
      durationMin: 45,
      notes: 'Initial session',
      rpe: 6,
      completed: true,
    })
    await t1Dev1.engine.sync()

    await t2Dev.engine.insert('checkins', 'chk-t2', {
      subjectId: 't2',
      planId: 'plan-t2',
      date: '2027-01-05',
      durationMin: 50,
      notes: 'Back felt looser',
      rpe: 5,
      completed: true,
    })
    await t2Dev.engine.sync()

    // 4. STRICT SUBJECT ISOLATION: Trainee 1 & 2 NEVER see each other's plans or check-ins!
    await t1Dev1.engine.pullChanges()
    await t2Dev.engine.pullChanges()

    expect((await t1Dev1.engine.list('plans')).items.map(r => r.id)).toEqual(['plan-t1'])
    expect((await t1Dev1.engine.list('checkins')).items.map(r => r.id)).toEqual(['chk-t1'])
    expect(await t1Dev1.engine.get('plans', 'plan-t2')).toBeNull()
    expect(await t1Dev1.engine.get('checkins', 'chk-t2')).toBeNull()

    expect((await t2Dev.engine.list('plans')).items.map(r => r.id)).toEqual(['plan-t2'])
    expect((await t2Dev.engine.list('checkins')).items.map(r => r.id)).toEqual(['chk-t2'])
    expect(await t2Dev.engine.get('plans', 'plan-t1')).toBeNull()
    expect(await t2Dev.engine.get('checkins', 'chk-t1')).toBeNull()

    // Cross-subject write attempt by Trainee 1 targeting t2 is rejected with 403!
    await t1Dev1.engine.insert('checkins', 'chk-hack', { subjectId: 't2', notes: 'unauthorized' }, { subjectId: 't2' })
    const hackPush = await t1Dev1.engine.pushOutbox()
    expect(hackPush.rejectedOps.some(r => r.code === 'forbidden' && r.recordId === 'chk-hack')).toBe(true)

    // 5. Coach updates plan-t1 -> Trainee 1 receives update (and SSE auto-pulls on t1Dev2!)
    await coachDev.engine.update('plans', 'plan-t1', { notes: 'Increase spring tension to 2 red' })
    await coachDev.engine.sync()

    await t1Dev1.engine.pullChanges()
    expect((await t1Dev1.engine.get<{ notes: string }>('plans', 'plan-t1'))?.body.notes).toBe(
      'Increase spring tension to 2 red',
    )

    // Wait briefly for SSE `{seq}` hint to trigger automatic pull on t1Dev2!
    await vi.waitFor(async () => {
      const rec = await t1Dev2.engine.get<{ notes: string }>('plans', 'plan-t1')
      expect(rec?.body.notes).toBe('Increase spring tension to 2 red')
    })
    t1Dev2.engine.stopRealtime()

    // Ensure both Trainee 1 devices have chk-t1 at same base revision before going offline!
    await t1Dev1.engine.pullChanges()
    await t1Dev2.engine.pullChanges()
    expect((await t1Dev2.engine.get<{ durationMin: number }>('checkins', 'chk-t1'))?.body.durationMin).toBe(45)

    // 6. DISJOINT-FIELD OFFLINE AUTO-MERGE: Dev1 edits `notes`, Dev2 edits `durationMin` offline!
    await t1Dev1.engine.update('checkins', 'chk-t1', { notes: 'Core felt super strong' })
    await t1Dev2.engine.update('checkins', 'chk-t1', { durationMin: 60 })

    // Dev1 pushes first, then Dev2 pushes -> server 3-way merges cleanly with ZERO conflicts!
    const push1 = await t1Dev1.engine.pushOutbox()
    expect(push1.pushed).toBe(1)
    expect(push1.conflicts).toHaveLength(0)

    const push2 = await t1Dev2.engine.pushOutbox()
    expect(push2.pushed).toBe(1)
    expect(push2.conflicts).toHaveLength(0)
    expect(push2.status).toBe('synced')

    await t1Dev1.engine.pullChanges()
    const mergedOnDev1 = (await t1Dev1.engine.get<{ notes: string; durationMin: number }>('checkins', 'chk-t1'))?.body
    const mergedOnDev2 = (await t1Dev2.engine.get<{ notes: string; durationMin: number }>('checkins', 'chk-t1'))?.body
    expect(mergedOnDev1).toMatchObject({ notes: 'Core felt super strong', durationMin: 60 })
    expect(mergedOnDev2).toMatchObject({ notes: 'Core felt super strong', durationMin: 60 })

    // 7. SAME-FIELD OFFLINE CONFLICT (`durationMin`): Dev1 sets 50, Dev2 sets 75 -> explicit ConflictEntry (no silent overwrite!)
    await t1Dev1.engine.update('checkins', 'chk-t1', { durationMin: 50 })
    await t1Dev2.engine.update('checkins', 'chk-t1', { durationMin: 75 })

    await t1Dev1.engine.pushOutbox()
    const conflictPush = await t1Dev2.engine.pushOutbox()
    expect(conflictPush.status).toBe('conflict')
    expect(conflictPush.conflicts).toHaveLength(1)

    const conflict = conflictPush.conflicts[0]
    expect(conflict.field).toBe('durationMin')
    expect(conflict.baseValue).toBe(60)
    expect(conflict.serverValue).toBe(50)
    expect(conflict.clientValue).toBe(75)
    // Neither local nor server was silently overwritten!
    expect((await t1Dev2.engine.get<{ durationMin: number }>('checkins', 'chk-t1'))?.body.durationMin).toBe(75)
    expect((await t1Dev1.engine.get<{ durationMin: number }>('checkins', 'chk-t1'))?.body.durationMin).toBe(50)

    // User resolves conflict explicitly with merged value { durationMin: 65 }!
    const resolved = await t1Dev2.engine.resolveConflict(conflict.conflictId, { merged: { durationMin: 65 } })
    expect(resolved.pushed).toBe(true)
    expect(await t1Dev2.engine.getStatus()).toBe('synced')
    expect(await t1Dev2.engine.getConflicts()).toHaveLength(0)

    await t1Dev1.engine.pullChanges()
    expect((await t1Dev1.engine.get<{ durationMin: number }>('checkins', 'chk-t1'))?.body.durationMin).toBe(65)
    expect((await t1Dev2.engine.get<{ durationMin: number }>('checkins', 'chk-t1'))?.body.durationMin).toBe(65)

    // 8. BOOKING RACE (`unique_key` constraint): Trainee 1 & 2 race `book_slot` for same slot -> EXACT 1 winner, 1 domain 409!
    const { app: t1Sdk } = createAppSdk(t1Dev1.engine.createSdkTransport(), { appId: pilatesManifest.appId })
    const { app: t2Sdk } = createAppSdk(t2Dev.engine.createSdkTransport(), { appId: pilatesManifest.appId })

    const raceResults = await Promise.allSettled([
      t1Sdk.action.invoke<{ bookingId: string; status: string }>('book_slot', { slotId: 'slot-mon-10' }),
      t2Sdk.action.invoke<{ bookingId: string; status: string }>('book_slot', { slotId: 'slot-mon-10' }),
    ])
    const winners = raceResults.filter(r => r.status === 'fulfilled')
    const losers = raceResults.filter(r => r.status === 'rejected')
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)

    const loserReason = (losers[0] as PromiseRejectedResult).reason
    expect(loserReason).toBeInstanceOf(DataSpaceApiError)
    expect((loserReason as DataSpaceApiError).status).toBe(409)
    expect((loserReason as DataSpaceApiError).code).toBe('unique_key_conflict')
    // Loser did NOT receive winner's private booking record!
    expect(((loserReason as DataSpaceApiError).body as { existingRecord?: unknown }).existingRecord).toBeNull()

    // Also verify outbox direct uniqueKey race cleanup removes optimistic losing local record!
    await t1Dev1.engine.insert(
      'bookings',
      'direct-win',
      { slotId: 'slot-tue-09', subjectId: 't1', status: 'confirmed' },
      { uniqueKey: 'slot:slot-tue-09' },
    )
    await t1Dev1.engine.pushOutbox()

    await t2Dev.engine.insert(
      'bookings',
      'direct-lose',
      { slotId: 'slot-tue-09', subjectId: 't2', status: 'confirmed' },
      { uniqueKey: 'slot:slot-tue-09' },
    )
    const directRacePush = await t2Dev.engine.pushOutbox()
    expect(directRacePush.rejectedOps.some(r => r.code === 'unique_key_conflict' && r.uniqueKey === 'slot:slot-tue-09')).toBe(
      true,
    )
    expect(await t2Dev.engine.get('bookings', 'direct-lose')).toBeNull()

    // 9. COACH REASSIGNS `plan-t2` FROM `t2` TO `t1` -> `t2` IMMEDIATELY DELETES GHOST CACHE VIA `revoke_subject`!
    expect(await t2Dev.engine.get('plans', 'plan-t2')).not.toBeNull()
    await coachDev.engine.update('plans', 'plan-t2', { subjectId: 't1' }, { subjectId: 't1' })
    await coachDev.engine.sync()

    const t2PullAfterReassign = await t2Dev.engine.pullChanges()
    expect(t2PullAfterReassign.revokedSubjects).toEqual([
      expect.objectContaining({ collection: 'plans', recordId: 'plan-t2' }),
    ])
    expect(await t2Dev.engine.get('plans', 'plan-t2')).toBeNull() // Ghost record IMMEDIATELY purged!

    await t1Dev1.engine.pullChanges()
    expect((await t1Dev1.engine.get<{ subjectId: string; title: string }>('plans', 'plan-t2'))?.body).toMatchObject({
      subjectId: 't1',
      title: 'Posture & Spine B',
    })

    // 10. SHARED -> LOCAL FORK + LOCAL EXPORTED FILE before revocation!
    await t2Dev.store.files.write(t2Dev.partitionId, t2Dev.installationId, 'exports/trainee2-log.csv', 'date,min\n2027-01-05,50')
    const t2Fork = await forkSharedToLocal({
      store: t2Dev.store,
      sourcePartitionId: t2Dev.partitionId,
      sourceInstallationId: t2Dev.installationId,
    })
    expect(t2Fork.sourceSpaceId).toBe(space.spaceId)
    expect(t2Fork.localSpaceId).not.toBe(space.spaceId)
    expect(t2Fork.recordCount).toBeGreaterThanOrEqual(1) // Includes chk-t2 (+ slot)
    expect(t2Fork.fileCount).toBe(1)

    // Mutating the local fork does NOT affect shared space!
    await t2Dev.store.update(t2Fork.targetPartitionId, t2Fork.targetInstallationId, 'checkins', 'chk-t2', {
      notes: 'Private local fork reflection',
    })

    // 11. COACH REVOKES `t2` -> `t2` next sync fails & purges shared cache cleanly while preserving local exports & fork!
    const oldT2GrantId = (await t2Dev.engine.getState()).grantId!
    await coachClient.revokeMember(space.spaceId, 'trainee-2', { reason: 'Membership paused' })

    const t2PullAfterRevoke = await t2Dev.engine.pullChanges()
    expect(t2PullAfterRevoke.status).toBe('revoked')
    expect(t2PullAfterRevoke.revoked).toBe(true)
    expect(await t2Dev.engine.getStatus()).toBe('revoked')

    // All shared cached records purged cleanly!
    expect((await t2Dev.engine.list('plans')).items).toHaveLength(0)
    expect((await t2Dev.engine.list('checkins')).items).toHaveLength(0)
    expect((await t2Dev.engine.list('slots')).items).toHaveLength(0)
    expect((await t2Dev.engine.list('bookings')).items).toHaveLength(0)

    // Already-exported local file AND local fork remain 100% intact!
    const notice = await t2Dev.engine.getRevocationNotice()
    expect(notice?.localExportsPreserved).toBe(true)
    expect(notice?.exportedFiles).toEqual(['exports/trainee2-log.csv'])
    expect(await t2Dev.store.files.read(t2Dev.partitionId, t2Dev.installationId, 'exports/trainee2-log.csv')).toBe(
      'date,min\n2027-01-05,50',
    )
    expect(
      (await t2Dev.store.get<{ notes: string }>(t2Fork.targetPartitionId, t2Fork.targetInstallationId, 'checkins', 'chk-t2'))
        ?.body.notes,
    ).toBe('Private local fork reflection')

    // Verify revoked old grant is strictly rejected by server!
    await expect(
      t2Client.getChanges(space.spaceId, { after: 0, grantId: oldT2GrantId }),
    ).rejects.toMatchObject({ status: 404, code: 'space_revoked' })

    // 12. COACH RE-INVITES `t2` -> old `grantId` rejected -> `409 snapshot_required` triggers atomic snapshot replace & resumes cleanly!
    await coachDev.engine.insert('plans', 'plan-t2-return', {
      subjectId: 't2',
      title: 'Welcome Back Core',
      focus: 'Mat Fundamentals',
      durationMin: 40,
      notes: 'Ease back in smoothly',
      coachId: 'coach',
      status: 'active',
    })
    await coachDev.engine.sync()

    const reInvite = await coachClient.createInvite(space.spaceId, {
      inviteeUserId: 'trainee-2',
      role: 'member',
      subjectId: 't2',
    })

    // Accept invite WITHOUT auto snapshot so we explicitly verify BOTH old grantId rejection AND 409 snapshot_required!
    const reAccepted = await t2Dev.engine.acceptInvite(reInvite.inviteId, { pullInitialSnapshot: false })
    expect(reAccepted.invite.grantId).not.toBe(oldT2GrantId)
    expect(reAccepted.invite.joinedSeq).toBeGreaterThan(0)

    // Old grantId is STILL rejected even after re-invite (`409 grant_mismatch_or_revoked`)!
    await expect(
      t2Client.getChanges(space.spaceId, { after: reAccepted.invite.joinedSeq, grantId: oldT2GrantId }),
    ).rejects.toMatchObject({ status: 409, code: 'grant_mismatch_or_revoked' })

    // Cursor 0 < joinedSeq -> server returns `409 snapshot_required` -> engine automatically runs atomic snapshot replace!
    const resumedPull = await t2Dev.engine.pullChanges()
    expect(resumedPull.snapshotResynced).toBe(true)
    expect(resumedPull.status).toBe('synced')
    expect(resumedPull.cursor).toBeGreaterThanOrEqual(reAccepted.invite.joinedSeq)

    // Trainee 2 now sees new plan + own prior check-in, still ZERO access to reassigned `plan-t2` or `t1`'s data!
    expect((await t2Dev.engine.list('plans')).items.map(r => r.id)).toEqual(['plan-t2-return'])
    expect((await t2Dev.engine.list('checkins')).items.map(r => r.id)).toEqual(['chk-t2'])
    expect(await t2Dev.engine.get('plans', 'plan-t2')).toBeNull()
    expect(await t2Dev.engine.get('plans', 'plan-t1')).toBeNull()

    // Trainee 2 writes & syncs cleanly on the new grant!
    await t2Dev.engine.insert('checkins', 'chk-t2-return', {
      subjectId: 't2',
      planId: 'plan-t2-return',
      date: '2027-01-08',
      durationMin: 40,
      notes: 'Glad to be back!',
      rpe: 6,
      completed: true,
    })
    const resumedSync = await t2Dev.engine.sync()
    expect(resumedSync.push.pushed).toBe(1)
    expect(resumedSync.status).toBe('synced')

    coachDev.engine.dispose()
    t1Dev1.engine.dispose()
    t1Dev2.engine.dispose()
    t2Dev.engine.dispose()
  })
})

describe('Conflict Resolution Strategies (keep_local & accept_server) & C12 StateLifecycleManager Interop', () => {
  test('supports keep_local (preserving non-conflicting server fields) and accept_server cleanly', async () => {
    const server = new MockDataSpaceServer()
    const client = server.createClient('alice')
    const space = await client.createSpace({
      appId: 'app_notes',
      releaseId: 'rel_notes_v1',
      releaseDigest: 'a'.repeat(64),
      mode: 'personal',
      title: 'Notes',
      mergeableFields: { notes: ['title', 'body', 'tag'] },
    })

    const makeDev = async (tag: string) => {
      const store = new WebAppDataStore({ backend: 'memory' })
      const part = accountPartitionId('https://dataspace.test', 'inst1', `alice-${tag}`)
      await store.partitions.register({ partitionId: part, ownership: 'account', accountId: 'alice' })
      const engine = new DataSpaceSyncEngine({
        store,
        partitionId: part,
        installationId: `inst-${tag}`,
        appId: 'app_notes',
        client,
      })
      await engine.bindSpace({ spaceId: space.spaceId, grantId: space.grantId, mode: 'personal', role: 'owner' })
      return { store, part, engine }
    }

    const d1 = await makeDev('d1')
    const d2 = await makeDev('d2')

    await d1.engine.insert('notes', 'n1', { title: 'Original', body: 'Hello', tag: 'v1' })
    await d1.engine.sync()
    await d2.engine.pullChanges()

    // Test 1: keep_local preserves server's non-conflicting `tag` change while applying local `title`!
    await d1.engine.update('notes', 'n1', { title: 'Server Title', tag: 'server-tag' })
    await d2.engine.update('notes', 'n1', { title: 'Local Title' })
    await d1.engine.pushOutbox()
    const c1 = (await d2.engine.pushOutbox()).conflicts[0]
    expect(c1.field).toBe('title')

    await d2.engine.resolveConflict(c1.conflictId, 'keep_local')
    await d1.engine.pullChanges()
    expect((await d1.engine.get('notes', 'n1'))?.body).toEqual({
      title: 'Local Title',
      body: 'Hello',
      tag: 'server-tag',
    })

    // Test 2: accept_server adopts authoritative server body cleanly!
    await d1.engine.update('notes', 'n1', { body: 'Server wins body' })
    await d2.engine.update('notes', 'n1', { body: 'Local loses body' })
    await d1.engine.pushOutbox()
    const c2 = (await d2.engine.pushOutbox()).conflicts[0]
    expect(c2.field).toBe('body')

    await d2.engine.resolveConflict(c2.conflictId, 'accept_server')
    expect((await d2.engine.get('notes', 'n1'))?.body).toEqual({
      title: 'Local Title',
      body: 'Server wins body',
      tag: 'server-tag',
    })
    expect(await d2.engine.getStatus()).toBe('synced')

    d1.engine.dispose()
    d2.engine.dispose()
  })

  test('coordinates with StateLifecycleManager (C12) so 401 session_revoked stashes account partition without touching Personal Mode fork', async () => {
    const store = new WebAppDataStore({ backend: 'memory' })
    const c12 = new StateLifecycleManager(store)

    const accountPart = (await c12.registerAccountPartition('https://dataspace.test', 'inst1', 'alice')).partitionId
    const personalPart = (await c12.registerPersonalPartition('dev-1')).partitionId

    await store.put(accountPart, 'shared-inst', 'plans', 'p1', { title: 'Shared Plan' })
    const forked = await forkSharedToLocal({
      store,
      sourcePartitionId: accountPart,
      sourceInstallationId: 'shared-inst',
      targetPartitionId: personalPart,
      targetInstallationId: 'personal-fork',
    })

    // Stash Alice's account partition on 401 session_revoked
    await c12.handleAuthError('alice', 401, 'session_revoked')
    await expect(store.get(accountPart, 'shared-inst', 'plans', 'p1')).rejects.toMatchObject({
      code: 'PARTITION_LOCKED',
    })

    // Personal Mode fork remains 100% accessible offline!
    expect(
      (await store.get<{ title: string }>(forked.targetPartitionId, forked.targetInstallationId, 'plans', 'p1'))?.body
        .title,
    ).toBe('Shared Plan')

    // Re-auth restores Alice's account partition intact
    await c12.onReauthenticate('alice')
    expect((await store.get<{ title: string }>(accountPart, 'shared-inst', 'plans', 'p1'))?.body.title).toBe(
      'Shared Plan',
    )
  })
})

describe('Adversarial Sync Cases: Chained Offline Edits, Direct-Store Mid-Migration Diffs, .env/Action Scrubbing & Idempotent Retry', () => {
  test('chained same-millisecond offline edits on IndexedDB auto-merge cleanly with disjoint remote edit without false self-conflict', async () => {
    installMockIndexedDb()
    const server = new MockDataSpaceServer()
    const client = server.createClient('bob')
    const space = await client.createSpace({
      appId: 'app_ledger',
      releaseId: 'rel_1',
      releaseDigest: 'c'.repeat(64),
      mode: 'personal',
      title: 'Ledger',
      mergeableFields: { transactions: ['note', 'amountCents', 'category'] },
    })

    const store1 = new WebAppDataStore({ backend: 'indexeddb', dbName: 'chain-dev1' })
    const store2 = new WebAppDataStore({ backend: 'indexeddb', dbName: 'chain-dev2' })
    const part1 = personalPartitionId('d1')
    const part2 = personalPartitionId('d2')
    await store1.partitions.register({ partitionId: part1, ownership: 'device' })
    await store2.partitions.register({ partitionId: part2, ownership: 'device' })

    const dev1 = new DataSpaceSyncEngine({ store: store1, partitionId: part1, installationId: 'i1', appId: 'app_ledger', client })
    const dev2 = new DataSpaceSyncEngine({ store: store2, partitionId: part2, installationId: 'i2', appId: 'app_ledger', client })
    await dev1.bindSpace({ spaceId: space.spaceId, grantId: space.grantId, mode: 'personal', role: 'owner' })
    await dev2.bindSpace({ spaceId: space.spaceId, grantId: space.grantId, mode: 'personal', role: 'owner' })

    await dev1.insert('transactions', 'tx-chain', { note: 'v1', amountCents: 1000, category: 'food' })
    await dev1.sync()
    await dev2.pullChanges()

    // Dev2 edits disjoint field `category` and pushes (server rev 2)
    await dev2.update('transactions', 'tx-chain', { category: 'dining' })
    await dev2.pushOutbox()

    // Dev1 makes 3 rapid chained offline edits on the SAME record before pushing!
    await dev1.update('transactions', 'tx-chain', { note: 'v2' })
    await dev1.update('transactions', 'tx-chain', { note: 'v3' })
    await dev1.update('transactions', 'tx-chain', { amountCents: 2500 })

    const push = await dev1.pushOutbox()
    expect(push.pushed).toBe(3)
    expect(push.conflicts).toHaveLength(0)
    expect(push.status).toBe('synced')

    // Dev1 immediately converges to BOTH its chained edits AND Dev2's disjoint `category: 'dining'`!
    expect((await dev1.get('transactions', 'tx-chain'))?.body).toEqual({
      note: 'v3',
      amountCents: 2500,
      category: 'dining',
    })

    dev1.dispose()
    dev2.dispose()
  })

  test('recovers cleanly when network fails before POST /api/spaces and user performs direct store update/delete/insert mid-migration', async () => {
    const server = new MockDataSpaceServer()
    const client = server.createClient('carol')
    const store = new WebAppDataStore({ backend: 'memory' })
    const part = personalPartitionId('carol-dev')
    await store.partitions.register({ partitionId: part, ownership: 'device' })
    await store.installations.put({
      installationId: 'inst-carol',
      appId: 'app_carol',
      releaseId: 'rel_carol_v1',
      scope: part,
      partitionId: part,
      ownership: 'device',
      installedAt: Date.now(),
      updatedAt: Date.now(),
      state: 'installed',
    })

    await store.insert(part, 'inst-carol', 'transactions', 'r1', { note: 'Original r1', amountCents: 100 })
    await store.insert(part, 'inst-carol', 'transactions', 'r2', { note: 'Will delete r2', amountCents: 200 })

    // Server completely unreachable before POST /api/spaces!
    server.setFaultInjector(() => 'network_before')
    const interrupted = await promoteToRemote({
      store,
      client,
      partitionId: part,
      installationId: 'inst-carol',
      scope: part,
      targetMode: 'personal',
      uploadRelease: false,
      migrationId: 'mig-carol',
    })
    expect(interrupted.status).toBe('migrating')

    // User directly mutates local AppDataStore offline while in migrating state:
    // updates r1, deletes r2, inserts brand-new r3!
    await store.update(part, 'inst-carol', 'transactions', 'r1', { note: 'Edited offline r1' })
    await store.delete(part, 'inst-carol', 'transactions', 'r2')
    await store.insert(part, 'inst-carol', 'transactions', 'r3', { note: 'Added offline r3', amountCents: 300 })

    // Server returns -> resumePromotion seeds frozen [r1, r2] then flushes reconciled diffs!
    server.setFaultInjector(null)
    const resumed = await resumePromotion({
      store,
      client,
      partitionId: part,
      installationId: 'inst-carol',
      scope: part,
    })
    expect(resumed.status).toBe('synced')
    if (resumed.status !== 'synced') throw new Error('Expected synced')
    expect(resumed.seededCount).toBe(2)
    expect(resumed.postSnapshotFlushedCount).toBe(3) // update r1 + delete r2 + insert r3

    const snap = await client.getSnapshot(resumed.spaceId, resumed.grantId)
    const byId = Object.fromEntries(snap.records.map(r => [r.recordId, r.body]))
    expect(byId).toEqual({
      r1: { note: 'Edited offline r1', amountCents: 100 },
      r3: { note: 'Added offline r3', amountCents: 300 },
    })
  })

  test('blocks .env files during previewPromotion/promoteToRemote, blocks secrets in invokeAction, and replays idempotent opId after mid-flight disconnect', async () => {
    const server = new MockDataSpaceServer()
    const client = server.createClient('dave')
    const store = new WebAppDataStore({ backend: 'memory' })
    const part = personalPartitionId('dave-dev')
    await store.partitions.register({ partitionId: part, ownership: 'device' })

    // 1. `.env` file in store.files is caught by previewPromotion & promoteToRemote!
    await store.files.write(part, 'inst-env', 'config/.env.local', 'API_URL=https://local.test')
    const preview = await previewPromotion(store, part, 'inst-env', part, { targetMode: 'personal' })
    expect(preview.canProceed).toBe(false)
    expect(preview.blockedSecrets.some(f => f.reason === 'env_file' && f.filePath === 'config/.env.local')).toBe(true)

    await expect(
      promoteToRemote({
        store,
        client,
        partitionId: part,
        installationId: 'inst-env',
        scope: part,
        targetMode: 'personal',
        uploadRelease: false,
      }),
    ).rejects.toThrow(SecretScrubError)

    // 2. invokeAction blocks secrets BEFORE hitting network AND network_after_commit retries idempotently!
    const space = await client.createSpace({
      appId: 'app_pilates',
      releaseId: 'rel_p1',
      releaseDigest: 'd'.repeat(64),
      mode: 'shared',
      title: 'Studio',
    })
    const engine = new DataSpaceSyncEngine({
      store,
      partitionId: part,
      installationId: 'inst-dave-sync',
      appId: 'app_pilates',
      client,
    })
    await engine.bindSpace({ spaceId: space.spaceId, grantId: space.grantId, mode: 'shared', role: 'owner' })

    await expect(
      engine.invokeAction('book_slot', { slotId: 'slot-1', note: 'Bearer super_secret_token_999' }),
    ).rejects.toThrow(SecretScrubError)
    expect(server.requestLog.some(r => r.rawBody.includes('super_secret_token_999'))).toBe(false)

    // 3. Mid-flight disconnect AFTER server commits op -> client stays pending/offline and retries exact opId idempotently!
    await engine.insert('plans', 'p-idem', { title: 'Idempotent plan', durationMin: 30 })
    let droppedOnce = false
    server.setFaultInjector(ctx => {
      if (!droppedOnce && ctx.method === 'POST' && ctx.path.endsWith('/ops')) {
        droppedOnce = true
        return 'network_after_commit'
      }
      return null
    })

    const offlinePush = await engine.pushOutbox()
    expect(offlinePush.status).toBe('offline')
    expect(offlinePush.offline).toBe(true)
    expect(offlinePush.pushed).toBe(0)

    server.setFaultInjector(null)
    const retryPush = await engine.pushOutbox()
    expect(retryPush.status).toBe('synced')
    expect(retryPush.pushed).toBe(1)

    // Server revision MUST still be 1 (replayed idempotently, never double-applied!)
    const serverSnap = await client.getSnapshot(space.spaceId, space.grantId)
    const planRec = serverSnap.records.find(r => r.recordId === 'p-idem')
    expect(planRec?.revision).toBe(1)

    engine.dispose()
  })
})
