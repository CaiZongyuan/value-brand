import * as z from 'zod/mini'
import { checkSize } from '../widgets/engine.ts'
import { newId } from '../widgets/store.ts'
import { projectLimits, type ProjectData, type ProjectRecord } from './contract.ts'
import { emptyData, parseData, storedData } from './data.ts'
import { access, notify, ProjectConflict, readRecords } from './storage.ts'
import { boundedArray, draftSchema, lockSchema, projectSchema } from './validate.ts'

export { ProjectConflict, subscribeProjects } from './storage.ts'

const maxBackupBytes = 8 * 1024 * 1024
const positive = z.int().check(z.positive())
const count = z.int().check(z.nonnegative())
const timestamp = count.check(z.lte(8_640_000_000_000_000))
const message = z.string().check(z.maxLength(16_384))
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

export function storedRecord(raw: unknown, id?: string): ProjectRecord | undefined {
  if (raw === undefined || typeof raw === 'number') return undefined
  const record = recordSchema.parse(raw)
  if (record.revision === 0 || (id !== undefined && record.id !== id)) throw new Error('本机工程记录无效。')
  return record
}

export async function listProjects(scope: string): Promise<ProjectRecord[]> {
  const records = await readRecords(scope)
  return records.map(raw => storedRecord(raw)).filter(record => record !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getProject(scope: string, id: string): Promise<ProjectRecord | undefined> {
  return access(scope, id, 'readonly', ['record'], ({ record }) => storedRecord(record, id))
}

export function nextRecord(snapshot: ProjectRecord, previous: number, updatedAt: number) {
  const next = {
    ...snapshot,
    revision: positive.parse(previous + 1),
    updatedAt: timestamp.parse(Math.max(Date.now(), updatedAt + 1)),
  }
  // Reserve room for data that can grow after publication.
  checkSize(JSON.stringify(next), maxBackupBytes - projectLimits.dataBytes - 256, '工程版本和开发记录过大。')
  return next
}

async function save(scope: string, record: ProjectRecord, initialData?: ProjectData) {
  const result = recordSchema.safeParse(record)
  if (!result.success) throw new Error('工程草稿、开发记录或版本信息无效。')
  const snapshot = result.data
  const saved = await access(scope, snapshot.id, 'readwrite', initialData ? ['record', 'data'] : ['record'], (row, write) => {
    const current = storedRecord(row.record, snapshot.id)
    if ((current?.revision ?? 0) !== snapshot.revision) throw new ProjectConflict()
    const previous = typeof row.record === 'number' ? positive.parse(row.record) : snapshot.revision
    const next = nextRecord(snapshot, previous, current?.updatedAt ?? 0)
    if (!current) {
      write({ record: next, data: { generation: next.revision, value: initialData ?? emptyData(), localFunctions: true } })
    } else if (initialData && !current.versions.length && next.versions.length === 1) {
      const data = storedData(row.data)
      const { state, tables, files, functions } = data.value
      const empty = [state, tables, files, functions ?? {}].every(part => !Object.keys(part).length)
      write({ record: next, data: empty ? { ...data, value: initialData } : data })
    } else write({ record: next })
    return next
  })
  notify(scope)
  return saved
}

export function saveProject(scope: string, record: ProjectRecord, trial?: ProjectData): Promise<ProjectRecord> {
  return save(scope, record, trial && parseData(trial))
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
