import * as z from 'zod/mini'
import { t } from '../../ui/i18n'
import { encodeState } from '../widgets/engine'
import type { ProjectRecord } from './contract'
import { parseData, storedData } from './data'
import { access, notifyData, ProjectConflict } from './storage'
import { storedRecord } from './store'
import { request, type SyncHost } from './sync'
import { functionPath, projectId } from './sync-contract'
import { boundedArray, functionName, plainObject } from './validate'

const digest = z.string().check(z.regex(/^[a-f0-9]{64}$/))
const inventory = z.strictObject({
  version: digest,
  functions: z.array(z.strictObject({
    name: z.string().check(z.maxLength(128)), state: z.custom<Record<string, unknown>>(plainObject),
    receipts: boundedArray(8, z.strictObject({ requestId: z.uuid(), digest, result: z.unknown() })),
  })),
})
export type LegacyFunctions = z.infer<typeof inventory>
const endpoint = (id: string) => functionPath + '/' + encodeURIComponent(projectId.parse(id))

export async function reviewLegacy(host: SyncHost, id: string, signal: AbortSignal) {
  const result = inventory.safeParse(await request(host, endpoint(id), signal))
  if (!result.success) throw new Error(t('旧函数记录格式无效，请保留原件。', 'Legacy records are invalid. Keep the originals.'))
  for (const fn of result.data.functions) {
    encodeState(fn.state)
    for (const receipt of fn.receipts) encodeState({ result: receipt.result })
  }
  return result.data
}

export function clearLegacy(host: SyncHost, id: string, version: string, signal: AbortSignal) {
  return request(host, endpoint(id) + '?version=' + digest.parse(version), signal, { method: 'DELETE' })
}

export async function migrateFunctions(host: SyncHost, record: ProjectRecord, version: string, signal: AbortSignal) {
  const latest = await reviewLegacy(host, record.id, signal)
  if (latest.version !== version) throw new ProjectConflict()
  const names = new Set(record.versions.flatMap(entry => Object.keys(entry.project.functions)))
  if (latest.functions.some(fn => !functionName(fn.name) || !names.has(fn.name))) {
    throw new Error(t('存在无法匹配的旧函数，请保留实例原件并核对工程版本。',
      'Some legacy functions cannot be matched. Keep the instance copy and check the project versions.'))
  }
  const functions = Object.fromEntries(latest.functions.map(fn => [fn.name, fn.state]))
  await access(host.scope, record.id, 'readwrite', ['record', 'data'], (row, write) => {
    if (signal.aborted || storedRecord(row.record, record.id)?.revision !== record.revision) throw new ProjectConflict()
    const data = storedData(row.data)
    if (data.localFunctions || data.value.functions) throw new ProjectConflict()
    const value = latest.functions.length ? parseData({ ...data.value, functions }) : data.value
    write({ data: { ...data, value, localFunctions: true } })
  })
  notifyData(host.scope, record.id)
}
