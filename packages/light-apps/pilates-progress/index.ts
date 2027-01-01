import type { BusinessClient } from '../../client-runtime/business'
import { HttpError } from '../../client-runtime'
import type {
  DynamicRecordQueryResult,
  DynamicRecordView,
} from '../../contracts/business-definition'

export type PilatesFocusArea = 'core' | 'spine' | 'pelvic' | 'postpartum' | 'rehab'

export type PilatesPhotoFileRef = {
  fileId: string
  name: string
  mime?: string
  sizeBytes?: number
  caption?: string
}

export type PilatesProgressInput = {
  sessionDate: string
  postureScore: number
  coreEnduranceSec: number
  flexibilityScore: number
  focusArea: PilatesFocusArea
  coachNotes: string
  memberFeedback: string
  nextGoal: string
  photoFileRef?: PilatesPhotoFileRef | null
}

export type PilatesProgressRecord = PilatesProgressInput & {
  recordId: string
  subjectId: string
  revision: number
  updatedAt: number
  updatedBy?: string
}

export type PilatesMemberOption = {
  memberId: string
  name: string
  accountId: string | null
  tier?: string
  status?: string
}

export type PilatesMergeField = keyof PilatesProgressInput

export type PilatesMergeConflict = {
  recordId: string
  base: PilatesProgressRecord
  local: PilatesProgressInput
  server: PilatesProgressRecord
  conflictingFields: PilatesMergeField[]
  autoMerged: PilatesProgressInput
}

export type PilatesOfflineDraft = {
  draftId: string
  kind: 'create' | 'update'
  recordId?: string
  baseRevision?: number
  baseSnapshot?: PilatesProgressRecord
  subjectId: string
  payload: PilatesProgressInput
  queuedAt: number
  conflict?: PilatesMergeConflict | null
}

export type PilatesProgressStore = {
  queryRecords: (params: {
    objectId: string
    subjectId?: string
  }) => Promise<PilatesProgressRecord[]>
  createRecord: (params: {
    objectId: string
    subjectId: string
    body: PilatesProgressInput
  }) => Promise<PilatesProgressRecord>
  updateRecord: (params: {
    objectId: string
    recordId: string
    subjectId: string
    expectedRevision: number
    body: PilatesProgressInput
  }) => Promise<PilatesProgressRecord>
}

export class PilatesRevisionConflictError extends Error {
  readonly serverRecord: PilatesProgressRecord

  constructor(serverRecord: PilatesProgressRecord, message?: string) {
    super(message ?? `Revision conflict on ${serverRecord.recordId} (server r${serverRecord.revision})`)
    this.name = 'PilatesRevisionConflictError'
    this.serverRecord = serverRecord
  }
}

export const PILATES_FOCUS_AREAS: readonly {
  value: PilatesFocusArea
  labelZh: string
  labelEn: string
}[] = [
  { value: 'core', labelZh: '核心控制', labelEn: 'Core Control' },
  { value: 'spine', labelZh: '脊柱延展', labelEn: 'Spine Mobility' },
  { value: 'pelvic', labelZh: '骨盆稳定', labelEn: 'Pelvic Stability' },
  { value: 'postpartum', labelZh: '产后修复', labelEn: 'Postpartum Recovery' },
  { value: 'rehab', labelZh: '康复理疗', labelEn: 'Rehab & Alignment' },
]

export const PILATES_MERGEABLE_FIELDS: readonly PilatesMergeField[] = [
  'sessionDate',
  'postureScore',
  'coreEnduranceSec',
  'flexibilityScore',
  'focusArea',
  'coachNotes',
  'memberFeedback',
  'nextGoal',
  'photoFileRef',
]

const FOCUS_SET: ReadonlySet<string> = new Set(PILATES_FOCUS_AREAS.map((item) => item.value))

function clampScore(value: unknown, fallback = 80): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(1, Math.min(100, Math.round(num)))
}

function clampNonNegativeInt(value: unknown, fallback = 60): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(0, Math.round(num))
}

function normalizePhotoFileRef(raw: unknown): PilatesPhotoFileRef | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const fileId = typeof rec.fileId === 'string' ? rec.fileId.trim() : ''
  const name = typeof rec.name === 'string' ? rec.name.trim() : ''
  if (!fileId && !name) return null
  return {
    fileId: fileId || `file_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    name: name || fileId,
    ...(typeof rec.mime === 'string' && rec.mime ? { mime: rec.mime } : {}),
    ...(typeof rec.sizeBytes === 'number' && Number.isFinite(rec.sizeBytes)
      ? { sizeBytes: rec.sizeBytes }
      : {}),
    ...(typeof rec.caption === 'string' && rec.caption.trim()
      ? { caption: rec.caption.trim() }
      : {}),
  }
}

export function normalizePilatesInput(raw: Partial<PilatesProgressInput>): PilatesProgressInput {
  const focusCandidate = typeof raw.focusArea === 'string' ? raw.focusArea : 'core'
  const focusArea: PilatesFocusArea = FOCUS_SET.has(focusCandidate)
    ? (focusCandidate as PilatesFocusArea)
    : 'core'
  return {
    sessionDate:
      typeof raw.sessionDate === 'string' && raw.sessionDate.trim()
        ? raw.sessionDate.trim()
        : new Date().toISOString().slice(0, 10),
    postureScore: clampScore(raw.postureScore, 80),
    coreEnduranceSec: clampNonNegativeInt(raw.coreEnduranceSec, 60),
    flexibilityScore: clampScore(raw.flexibilityScore, 75),
    focusArea,
    coachNotes: typeof raw.coachNotes === 'string' ? raw.coachNotes.trim() : '',
    memberFeedback: typeof raw.memberFeedback === 'string' ? raw.memberFeedback.trim() : '',
    nextGoal: typeof raw.nextGoal === 'string' ? raw.nextGoal.trim() : '',
    photoFileRef: normalizePhotoFileRef(raw.photoFileRef),
  }
}

export function normalizeDynamicRecordToPilates(view: DynamicRecordView): PilatesProgressRecord {
  const body = (view.body && typeof view.body === 'object' ? view.body : {}) as Record<string, unknown>
  const input = normalizePilatesInput({
    sessionDate: typeof body.sessionDate === 'string' ? body.sessionDate : undefined,
    postureScore: typeof body.postureScore === 'number' ? body.postureScore : Number(body.postureScore),
    coreEnduranceSec:
      typeof body.coreEnduranceSec === 'number' ? body.coreEnduranceSec : Number(body.coreEnduranceSec),
    flexibilityScore:
      typeof body.flexibilityScore === 'number' ? body.flexibilityScore : Number(body.flexibilityScore),
    focusArea: typeof body.focusArea === 'string' ? (body.focusArea as PilatesFocusArea) : undefined,
    coachNotes: typeof body.coachNotes === 'string' ? body.coachNotes : typeof body.allergies === 'string' ? body.allergies : '',
    memberFeedback: typeof body.memberFeedback === 'string' ? body.memberFeedback : '',
    nextGoal: typeof body.nextGoal === 'string' ? body.nextGoal : typeof body.goal === 'string' ? body.goal : '',
    photoFileRef: normalizePhotoFileRef(body.photoFileRef),
  })
  return {
    recordId: view.recordId,
    subjectId: view.subjectId ?? (typeof body.memberId === 'string' ? body.memberId : ''),
    ...input,
    revision: view.revision,
    updatedAt: view.updatedAt,
    updatedBy: view.updatedBy,
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

export function detectThreeWayConflict(
  base: PilatesProgressRecord,
  local: PilatesProgressInput,
  server: PilatesProgressRecord,
): {
  hasConflict: boolean
  conflictingFields: PilatesMergeField[]
  autoMerged: PilatesProgressInput
} {
  const conflictingFields: PilatesMergeField[] = []
  const merged: Record<string, unknown> = {}

  for (const field of PILATES_MERGEABLE_FIELDS) {
    const baseVal = base[field] ?? null
    const localVal = local[field] ?? null
    const serverVal = server[field] ?? null

    if (valuesEqual(localVal, serverVal)) {
      merged[field] = serverVal
    } else if (valuesEqual(localVal, baseVal)) {
      merged[field] = serverVal
    } else if (valuesEqual(serverVal, baseVal)) {
      merged[field] = localVal
    } else {
      conflictingFields.push(field)
      merged[field] = serverVal
    }
  }

  return {
    hasConflict: conflictingFields.length > 0,
    conflictingFields,
    autoMerged: normalizePilatesInput(merged as Partial<PilatesProgressInput>),
  }
}

export function resolveThreeWayMerge(
  conflict: PilatesMergeConflict,
  strategy: 'keep_local' | 'keep_server' | 'field_by_field',
  fieldChoices?: Partial<Record<PilatesMergeField, 'local' | 'server'>>,
): PilatesProgressInput {
  if (strategy === 'keep_local') {
    return normalizePilatesInput(conflict.local)
  }
  if (strategy === 'keep_server') {
    return normalizePilatesInput(conflict.server)
  }
  const merged: Record<string, unknown> = { ...conflict.autoMerged }
  for (const field of conflict.conflictingFields) {
    const pick = fieldChoices?.[field] ?? 'local'
    merged[field] = pick === 'server' ? conflict.server[field] : conflict.local[field]
  }
  return normalizePilatesInput(merged as Partial<PilatesProgressInput>)
}

export function filterMemberVisibleRecords(
  records: readonly PilatesProgressRecord[],
  activeMemberId: string | null | undefined,
  accessRevoked: boolean,
): PilatesProgressRecord[] {
  if (accessRevoked || !activeMemberId) return []
  return records.filter((item) => item.subjectId === activeMemberId)
}

function buildDynamicBodyPayload(objectId: string, body: PilatesProgressInput): Record<string, unknown> {
  if (objectId === 'member_intake') {
    return {
      goal: body.nextGoal || `${body.focusArea} · 体态 ${body.postureScore}`,
      allergies: body.coachNotes || body.memberFeedback || '',
    }
  }
  const payload: Record<string, unknown> = {
    sessionDate: body.sessionDate,
    postureScore: body.postureScore,
    coreEnduranceSec: body.coreEnduranceSec,
    flexibilityScore: body.flexibilityScore,
    focusArea: body.focusArea,
    coachNotes: body.coachNotes,
    memberFeedback: body.memberFeedback,
    nextGoal: body.nextGoal,
  }
  if (body.photoFileRef) {
    payload.photoFileRef = body.photoFileRef
  }
  return payload
}

export function createBusinessClientPilatesStore(client: BusinessClient): PilatesProgressStore {
  return {
    async queryRecords({ objectId, subjectId }) {
      const res = await client.commandExecute('record.query', {
        input: {
          objectId,
          ...(subjectId ? { subjectId } : {}),
          limit: 200,
        },
      })
      const data = res.data as Partial<DynamicRecordQueryResult> | undefined
      const rawRecords = Array.isArray(data?.records) ? data.records : []
      return rawRecords.map(normalizeDynamicRecordToPilates)
    },

    async createRecord({ objectId, subjectId, body }) {
      const normalized = normalizePilatesInput(body)
      const res = await client.commandExecute('record.create', {
        input: {
          objectId,
          subjectId,
          body: buildDynamicBodyPayload(objectId, normalized),
        },
      })
      const view = res.data as DynamicRecordView | undefined
      if (view && typeof view.recordId === 'string') {
        return normalizeDynamicRecordToPilates(view)
      }
      return {
        recordId: `pil_${Date.now()}`,
        subjectId,
        ...normalized,
        revision: 1,
        updatedAt: Date.now(),
      }
    },

    async updateRecord({ objectId, recordId, subjectId, expectedRevision, body }) {
      const normalized = normalizePilatesInput(body)
      try {
        const res = await client.commandExecute('record.update', {
          input: {
            objectId,
            recordId,
            subjectId,
            body: buildDynamicBodyPayload(objectId, normalized),
          },
          expectedRevision,
        })
        const view = res.data as DynamicRecordView | undefined
        if (view && typeof view.recordId === 'string') {
          return normalizeDynamicRecordToPilates(view)
        }
        return {
          recordId,
          subjectId,
          ...normalized,
          revision: expectedRevision + 1,
          updatedAt: Date.now(),
        }
      } catch (reason) {
        if (reason instanceof HttpError && reason.status === 409) {
          const latestList = await this.queryRecords({ objectId, subjectId })
          const serverRecord = latestList.find((item) => item.recordId === recordId)
          if (serverRecord) {
            throw new PilatesRevisionConflictError(serverRecord, reason.message)
          }
        }
        throw reason
      }
    },
  }
}

export function createMemoryPilatesStore(initialRecords: readonly PilatesProgressRecord[] = []) {
  let seq = initialRecords.length + 1
  const records = new Map<string, PilatesProgressRecord>(
    initialRecords.map((item) => [item.recordId, { ...item }]),
  )

  const store: PilatesProgressStore & {
    getAll: () => PilatesProgressRecord[]
    applyServerMutation: (
      recordId: string,
      patch: Partial<PilatesProgressInput>,
      updatedBy?: string,
    ) => PilatesProgressRecord
  } = {
    async queryRecords({ subjectId }) {
      const all = Array.from(records.values())
        .filter((item) => (!subjectId ? true : item.subjectId === subjectId))
        .sort((a, b) => b.sessionDate.localeCompare(a.sessionDate) || b.updatedAt - a.updatedAt)
      return all.map((item) => ({ ...item }))
    },

    async createRecord({ subjectId, body }) {
      const normalized = normalizePilatesInput(body)
      const record: PilatesProgressRecord = {
        recordId: `pil_${String(seq++).padStart(3, '0')}`,
        subjectId,
        ...normalized,
        revision: 1,
        updatedAt: Date.now(),
        updatedBy: 'coach',
      }
      records.set(record.recordId, record)
      return { ...record }
    },

    async updateRecord({ recordId, subjectId, expectedRevision, body }) {
      const existing = records.get(recordId)
      if (!existing || existing.subjectId !== subjectId) {
        throw new Error(`Record ${recordId} not found`)
      }
      if (existing.revision !== expectedRevision) {
        throw new PilatesRevisionConflictError({ ...existing })
      }
      const normalized = normalizePilatesInput(body)
      const next: PilatesProgressRecord = {
        ...existing,
        ...normalized,
        revision: existing.revision + 1,
        updatedAt: Date.now(),
      }
      records.set(recordId, next)
      return { ...next }
    },

    getAll() {
      return Array.from(records.values()).map((item) => ({ ...item }))
    },

    applyServerMutation(recordId, patch, updatedBy = 'coach-remote') {
      const existing = records.get(recordId)
      if (!existing) throw new Error(`Record ${recordId} not found`)
      const next: PilatesProgressRecord = {
        ...existing,
        ...normalizePilatesInput({ ...existing, ...patch }),
        revision: existing.revision + 1,
        updatedAt: Date.now(),
        updatedBy,
      }
      records.set(recordId, next)
      return { ...next }
    },
  }

  return store
}

export { PilatesProgressApp, type PilatesProgressAppProps } from './PilatesProgressApp'
