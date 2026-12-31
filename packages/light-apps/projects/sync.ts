import { jsonPost, type Api } from '../../contracts'
import { t } from '../../ui/i18n'
import type { WidgetHost } from '../widgets/types'
import type { ProjectData, ProjectRecord } from './contract'
import { emptyData, storedData } from './data'
import { developing, emptyProject } from './session'
import { access, notify, ProjectConflict } from './storage'
import { nextRecord, storedRecord, trialRevision } from './store'
import {
  catalog, confirmation, detail, links, parseSnapshot, parts, projectId, syncPath,
  type Action, type Part, type Snapshot, type Summary, type SyncLinks,
} from './sync-contract'

export type SyncHost = WidgetHost & { server: string; instance: string; userId: string; api: Api; projectSync: true }
export function supportsSync(host?: WidgetHost): host is SyncHost {
  return !!(host?.projectSync && host.api && host.server && host.instance && host.userId &&
    host.scope === JSON.stringify([host.server, host.instance, host.userId]))
}

export async function request(host: SyncHost, path: string, signal: AbortSignal, init: RequestInit = {}) {
  if (!supportsSync(host)) throw new Error(t('请重新登录原实例。', 'Sign back in to the original instance.'))
  const { scope } = host
  signal.throwIfAborted()
  const headers = new Headers(init.headers)
  headers.set('X-Expected-User', host.userId)
  const url = path + (path.includes('?') ? '&' : '?') + 'instance=' + encodeURIComponent(host.instance)
  const result = await host.api<unknown>(url, {
    ...init, headers, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  })
  signal.throwIfAborted()
  if (scope !== host.scope || !supportsSync(host)) throw new ProjectConflict()
  return result
}

export async function listCopies(host: SyncHost, signal: AbortSignal, id?: string) {
  const query = id === undefined ? '' : '?projectId=' + encodeURIComponent(projectId.parse(id))
  const result = catalog.safeParse(await request(host, syncPath + query, signal))
  if (!result.success || result.data.some(item => id !== undefined && item.projectId !== id)) throw new ProjectConflict()
  return result.data
}

function endpoint(id: string, part: Part) {
  return syncPath + '/' + encodeURIComponent(projectId.parse(id)) + '/' + part
}

export async function hash(input: unknown) {
  if (!crypto.subtle) throw new Error(t('请通过 HTTPS 或安装版使用个人同步。', 'Use HTTPS or the installed app for personal sync.'))
  const bytes = new TextEncoder().encode(JSON.stringify(input))
  const result = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(result), n => n.toString(16).padStart(2, '0')).join('')
}

function snapshot(record: ProjectRecord, data: ProjectData, part: Part): Snapshot {
  const { draft, versions, prompt, turns } = record
  if (part === 'project') return { draft, versions }
  if (part === 'data') return { kind: draft.kind, data }
  return { kind: draft.kind, prompt, turns }
}

export function localCopy(scope: string, id: string) {
  return access(scope, id, 'readonly', ['record', 'data', 'sync', 'trial'], row => {
    const record = storedRecord(row.record, id)
    if (!record) return
    return { scope, record, data: storedData(row.data), links: links.parse(row.sync ?? {}), trialRevision: trialRevision(row.trial) }
  })
}
export type LocalCopy = NonNullable<Awaited<ReturnType<typeof localCopy>>>

function checkMigration(local: LocalCopy, part: Part) {
  if (part === 'data' && !local.data.localFunctions && local.record.versions.some(entry => Object.keys(entry.project.functions).length)) {
    throw new Error(t('请先核对并迁移旧函数记录。', 'Review and migrate legacy function data first.'))
  }
}

export function withLink(current: SyncLinks, part: Part, version: number, grant: number, digest: string) {
  const next = { ...current }
  if (grant) next[part] = { version, grant, digest }
  else delete next[part]
  return next
}

async function saveLink(scope: string, local: LocalCopy, part: Part, version: number, grant: number, digest: string, signal: AbortSignal) {
  const { id } = local.record
  await access(scope, id, 'readwrite', ['data', 'sync'], (row, write) => {
    const current = links.parse(row.sync ?? {})
    if (signal.aborted || storedData(row.data).generation !== local.data.generation ||
      JSON.stringify(current[part]) !== JSON.stringify(local.links[part])) throw new ProjectConflict()
    write({ sync: withLink(current, part, version, grant, digest) })
  })
}

export async function changeCopy(host: SyncHost, local: LocalCopy, part: Part, action: Action,
  remote: Summary | undefined, signal: AbortSignal) {
  const { id } = local.record
  if (local.scope !== host.scope || (remote && (remote.projectId !== id || remote.part !== part))) throw new ProjectConflict()
  let value: Snapshot | undefined
  if (action === 'start' || action === 'update') {
    checkMigration(local, part)
    value = parseSnapshot(part, snapshot(local.record, local.data.value, part))
  }
  const result = await submitCopy(host, id, part, action, remote, value, signal, async () => {
    const current = await localCopy(local.scope, id)
    if (!current || local.scope !== host.scope || current.record.revision !== local.record.revision ||
      current.data.generation !== local.data.generation || (value && part === 'data' && JSON.stringify(current.data) !== JSON.stringify(local.data)) ||
      JSON.stringify(current.links[part]) !== JSON.stringify(local.links[part])) throw new ProjectConflict()
  })
  await saveLink(local.scope, local, part, result.version, result.grant, result.digest, signal)
}

export async function submitCopy(host: SyncHost, id: string, part: Part, action: Action,
  remote: Summary | undefined, value: unknown, signal: AbortSignal, checkCurrent: () => Promise<void>) {
  if (remote && (remote.projectId !== id || remote.part !== part)) throw new ProjectConflict()
  const version = remote?.version ?? 0
  const digest = value ? await hash(value) : ''
  const requestId = await hash([id, part, action, version, digest])
  await checkCurrent()
  const result = confirmation.parse(await request(host, endpoint(id, part), signal,
    jsonPost({ requestId, version, action, value })))
  const expectedGrant = action === 'start' ? version + 1 : action === 'update' ? remote?.grant : 0
  if (result.version !== version + 1 || result.grant !== expectedGrant) throw new ProjectConflict()
  return { ...result, digest }
}

export async function readSnapshot(host: SyncHost, remote: Summary, signal: AbortSignal) {
  return readCopy(host, remote, signal, parseSnapshot)
}

export async function readCopy<T>(host: SyncHost, remote: Summary, signal: AbortSignal, parse: (part: Part, raw: unknown) => T) {
  const { projectId: id, part, version, digest, grant } = remote
  if (!digest) throw new ProjectConflict()
  const response = detail.parse(await request(host, endpoint(id, part) + '?version=' + version, signal))
  const value = parse(part, response.value)
  if (response.version !== version || response.digest !== digest || response.grant !== grant || await hash(value) !== digest) {
    throw new ProjectConflict()
  }
  return value
}

export async function restoreCopy(host: SyncHost, remote: Summary, local: LocalCopy | undefined, signal: AbortSignal, automatic = false) {
  const { scope } = host
  const { projectId: id, part, version, digest, grant } = remote
  if (!digest || (local && (local.scope !== scope || local.record.id !== id))) throw new ProjectConflict()
  if (local) checkMigration(local, part)
  const value = await readSnapshot(host, remote, signal)
  const kind = 'draft' in value ? value.draft.kind : value.kind
  const saved = await access(scope, id, 'readwrite', ['record', 'data', 'sync', 'trial'], (row, write) => {
    const current = storedRecord(row.record, id)
    const bindings = links.parse(row.sync ?? {})
    if (signal.aborted || host.scope !== scope || developing(scope, id) || current?.revision !== local?.record.revision ||
      JSON.stringify(bindings[part]) !== JSON.stringify(local?.links[part])) throw new ProjectConflict()
    const record = current ?? { ...emptyProject(kind, ''), id }
    if (record.draft.kind !== kind) throw new ProjectConflict()
    const data = current ? storedData(row.data) : { generation: 0, value: emptyData(), localFunctions: true }
    if ('data' in value && local && JSON.stringify(data) !== JSON.stringify(local.data)) throw new ProjectConflict()
    let discardTrial = !current
    if ('draft' in value) {
      discardTrial = !current || !!value.versions.length || JSON.stringify(record.draft) !== JSON.stringify(value.draft)
      // A private trial is intentionally absent from the source digest. Never discard newer inputs on a late restore.
      if (discardTrial && row.trial !== undefined && (automatic || trialRevision(row.trial) !== local?.trialRevision)) {
        throw new ProjectConflict()
      }
      record.draft = value.draft
      record.versions = value.versions
    } else if ('data' in value) data.value = value.data
    else {
      record.prompt = value.prompt
      record.turns = value.turns
    }
    const previous = typeof row.record === 'number' ? row.record : record.revision
    const next = nextRecord(record, previous, record.updatedAt)
    if (!current || part !== 'development') data.generation = next.revision
    write({ record: next, data, sync: withLink(bindings, part, version, grant, digest), ...(discardTrial && { trial: undefined }) })
    return next
  })
  notify(scope)
  return saved
}

export async function syncChanges(host: SyncHost, id: string, signal: AbortSignal, allowRestore: boolean) {
  const { scope } = host
  const bound = await access(scope, id, 'readonly', ['sync'], row => links.parse(row.sync ?? {}))
  if (!parts.some(part => bound[part]) || host.scope !== scope || developing(scope, id)) return
  const copies = await listCopies(host, signal, id)
  let failure: unknown
  for (const part of parts) {
    if (!bound[part]) continue
    signal.throwIfAborted()
    try {
      const local = await localCopy(scope, id)
      if (host.scope !== scope) throw new ProjectConflict()
      const link = local?.links[part]
      if (!link || !local || link.version !== bound[part].version) continue
      const remote = copies.find(copy => copy.part === part)
      if (!remote?.grant || remote.grant !== link.grant) {
        await saveLink(scope, local, part, 0, 0, '', signal)
        continue
      }
      if (remote.version < link.version || (remote.version === link.version && remote.digest !== link.digest)) throw new ProjectConflict()
      const digest = await hash(snapshot(local.record, local.data.value, part))
      if (digest === remote.digest) {
        if (link.version !== remote.version) await saveLink(scope, local, part, remote.version, remote.grant, digest, signal)
      } else if (remote.version === link.version) {
        await changeCopy(host, local, part, 'update', remote, signal)
      } else if (allowRestore && digest === link.digest) {
        await restoreCopy(host, remote, local, signal, true)
      } else throw new Error(t('其他设备有更新，请在「管理应用」中核对。', 'Review changes from another device in Manage app.'))
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}
