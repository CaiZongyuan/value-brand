import * as z from 'zod/mini'
import { checkSize } from '../widgets/engine.ts'
import { newId } from '../widgets/store.ts'
import { projectLimits, type ProjectData, type ProjectRecord, type ProjectVersion } from './contract.ts'
import { emptyData, parseData, storedData } from './data.ts'
import { access, notify, ProjectConflict, readRecords } from './storage.ts'
import { boundedArray, draftSchema, lockSchema, projectSchema } from './validate.ts'

export { ProjectConflict, subscribeProjects } from './storage.ts'

// Reinstall and sync restore advance the generation to a new record revision. Keep the
// revision seen by the page out of the published program, its backups and sync copies.
const versionRevisions = new WeakMap<ProjectVersion, number>()

function rememberRevision(record: ProjectRecord) {
  const current = record.versions.at(-1)
  if (current) versionRevisions.set(current, record.revision)
  return record
}

export function checkVersion(record: ProjectRecord | undefined, version: ProjectVersion, generation: number) {
  const current = record?.versions.at(-1)
  const revision = versionRevisions.get(version)
  if (!current || current.number !== version.number || current.createdAt !== version.createdAt ||
      (revision !== undefined && generation > revision) ||
      JSON.stringify(current.project) !== JSON.stringify(version.project) ||
      JSON.stringify(current.lock) !== JSON.stringify(version.lock)) throw new ProjectConflict()
  // A copied version loses its association with the stored record. Pin it on
  // first use so data calls and plugin approvals observe the same installation.
  if (revision === undefined) versionRevisions.set(version, record!.revision)
}

const maxBackupBytes = 8 * 1024 * 1024
const positive = z.int().check(z.positive())
const count = z.int().check(z.nonnegative())
const timestamp = count.check(z.lte(8_640_000_000_000_000))
const message = z.string().check(z.maxLength(16_384))
const utf8Encoder = new TextEncoder()
const fitsBundle = (text: string) => text.length <= projectLimits.bundleBytes && utf8Encoder.encode(text).byteLength <= projectLimits.bundleBytes
const turn = z.strictObject({
  request: message,
  answer: z.optional(message),
  summary: z.optional(message),
  startedAt: timestamp,
  status: z.enum(['running', 'ready', 'failed', 'stopped']),
  steps: boundedArray(64, z.string().check(z.maxLength(1024))),
  characters: z.optional(count),
  error: z.optional(message),
  version: z.optional(positive),
})
const version = z.strictObject({
  number: positive,
  createdAt: timestamp,
  project: projectSchema,
  lock: lockSchema,
  compiledHtml: z.optional(z.string().check(z.refine(fitsBundle))),
  contentDigest: z.optional(z.string().check(z.regex(/^[a-f0-9]{64}$/))),
  sdkVersion: z.optional(positive),
  reactRuntimeVersion: z.optional(z.string().check(z.maxLength(64))),
}).check(z.refine(({ project, lock }) => {
  const dependencies = Object.entries(project.dependencies)
  return Object.keys(lock).length === dependencies.length &&
    dependencies.every(([name, expected]) => lock[name]?.version === expected)
}))
export const content = {
  draft: draftSchema,
  prompt: message,
  turns: boundedArray(projectLimits.turns, turn),
  versions: boundedArray(projectLimits.versions, version).check(z.refine(history => history.every((entry, index) => {
    const previous = history[index - 1]
    return !previous || (entry.number === previous.number + 1 && entry.createdAt >= previous.createdAt)
  }))),
}
const recordSchema = z.strictObject({
  id: z.string().check(z.regex(/\S/), z.maxLength(1024)),
  revision: count,
  updatedAt: timestamp,
  ...content,
})
const backupSchema = z.strictObject({
  type: z.literal('fioly-project'), version: z.literal(1), ...content, data: z.unknown(),
})
const trialSchema = z.strictObject({ revision: positive, value: z.unknown() })

export function storedRecord(raw: unknown, id?: string): ProjectRecord | undefined {
  if (raw === undefined || typeof raw === 'number') return undefined
  const record = recordSchema.parse(raw)
  if (record.revision === 0 || (id !== undefined && record.id !== id)) throw new Error('本机工程记录无效。')
  return rememberRevision(record)
}

export async function listProjects(scope: string): Promise<ProjectRecord[]> {
  const records = await readRecords(scope)
  return records.map(raw => storedRecord(raw)).filter(record => record !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getProject(scope: string, id: string): Promise<ProjectRecord | undefined> {
  return access(scope, id, 'readonly', ['record'], ({ record }) => storedRecord(record, id))
}

export function trialRevision(raw: unknown) {
  return raw === undefined ? 0 : trialSchema.parse(raw).revision
}

function storedTrial(raw: unknown) {
  if (raw === undefined) return
  const { revision, value } = trialSchema.parse(raw)
  return { revision, value: parseData(value) }
}

// Trial writes have their own revision. Typing in the preview must not touch development history or trigger sync.
export function accessTrial(scope: string, record: ProjectRecord, change?: { revision: number; value: ProjectData }) {
  const { id, revision } = record
  const draft = JSON.stringify(draftSchema.parse(record.draft))
  return access(scope, id, change ? 'readwrite' : 'readonly', ['record', 'trial'], (row, write) => {
    const current = storedRecord(row.record, id)
    if (!current || current.revision !== revision || current.versions.length || JSON.stringify(current.draft) !== draft) {
      throw new ProjectConflict()
    }
    if (!change) return storedTrial(row.trial) ?? { revision: 0, value: undefined }
    if (trialRevision(row.trial) !== change.revision) throw new ProjectConflict()
    const trial = { revision: positive.parse(change.revision + 1), value: change.value }
    write({ trial })
    return trial
  })
}

export function nextRecord(snapshot: ProjectRecord, previous: number, updatedAt: number) {
  const next = {
    ...snapshot,
    revision: positive.parse(previous + 1),
    updatedAt: timestamp.parse(Math.max(Date.now(), updatedAt + 1)),
  }
  // Reserve room for data that can grow after publication.
  checkSize(JSON.stringify(next), maxBackupBytes - projectLimits.dataBytes - 256, '工程版本和开发记录过大。')
  return rememberRevision(next)
}

async function save(scope: string, record: ProjectRecord, initialData?: ProjectData, expectedTrial?: number) {
  const result = recordSchema.safeParse(record)
  if (!result.success) throw new Error('工程草稿、开发记录或版本信息无效。')
  const snapshot = result.data
  const fields: ('record' | 'data' | 'trial')[] = ['record']
  if (snapshot.versions.length === 1) fields.push('data', 'trial')
  else if (expectedTrial !== undefined) fields.push('trial')
  const saved = await access(scope, snapshot.id, 'readwrite', fields, (row, write) => {
    const current = storedRecord(row.record, snapshot.id)
    if ((current?.revision ?? 0) !== snapshot.revision) throw new ProjectConflict()
    if (expectedTrial !== undefined && trialRevision(row.trial) !== expectedTrial) throw new ProjectConflict()
    const previous = typeof row.record === 'number' ? positive.parse(row.record) : snapshot.revision
    const next = nextRecord(snapshot, previous, current?.updatedAt ?? 0)
    if (!current) {
      write({ record: next, trial: undefined, data: { generation: next.revision, value: initialData ?? emptyData(), localFunctions: true } })
    } else if (!current.versions.length && next.versions.length === 1) {
      const trial = storedTrial(row.trial)
      const matches = JSON.stringify(current.draft) === JSON.stringify(next.versions[0].project)
      const value = matches && trial ? trial.value : initialData
      const data = storedData(row.data)
      const { state, tables, files, functions } = data.value
      const empty = [state, tables, files, functions ?? {}].every(part => !Object.keys(part).length)
      // Promotion and deletion are a single commit. A failed publish leaves the entire trial available for retry.
      write({ record: next, trial: undefined, data: empty && value ? { ...data, value } : data })
    } else if (next.versions.length || JSON.stringify(current.draft) !== JSON.stringify(next.draft)) {
      write({ record: next, trial: undefined })
    } else write({ record: next })
    return next
  })
  notify(scope)
  return saved
}

export function saveProject(scope: string, record: ProjectRecord, trial?: ProjectData, expectedTrial?: number): Promise<ProjectRecord> {
  return save(scope, record, trial && record.versions.length === 1 ? parseData(trial) : undefined, expectedTrial)
}

export async function deleteProject(scope: string, { id, revision }: ProjectRecord): Promise<void> {
  await access(scope, id, 'readwrite', ['record'], ({ record }, write) => {
    const current = storedRecord(record, id)
    if (!current || current.revision !== revision) throw new ProjectConflict()
    write(current.revision)
  })
  notify(scope)
}

export function exportProject(scope: string, { id, revision }: ProjectRecord): Promise<string> {
  return access(scope, id, 'readonly', ['record', 'data'], row => {
    const current = storedRecord(row.record, id)
    if (!current || current.revision !== revision) throw new ProjectConflict()
    const { draft, prompt, turns, versions } = current
    const data = storedData(row.data).value
    const raw = JSON.stringify({ type: 'fioly-project', version: 1, draft, prompt, turns, versions, data })
    checkSize(raw, maxBackupBytes, '工程备份过大。')
    return raw
  })
}

export async function importProject(scope: string, raw: string): Promise<ProjectRecord> {
  let backup: z.infer<typeof backupSchema>
  let data: ProjectData
  try {
    checkSize(raw, maxBackupBytes, '工程备份过大。')
    backup = backupSchema.parse(JSON.parse(raw))
    data = parseData(backup.data)
  } catch {
    throw new Error('工程文件格式、大小或版本无效。')
  }
  const { draft, prompt, turns, versions } = backup
  return save(scope, { id: newId(), revision: 0, updatedAt: 0, draft, prompt, turns, versions }, data)
}
