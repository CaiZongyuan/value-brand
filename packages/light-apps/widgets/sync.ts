import { t } from '../../ui/i18n'
import { hash, listCopies, readCopy, submitCopy, withLink, type SyncHost } from '../projects/sync'
import { parts, type Action, type Part, type Summary } from '../projects/sync-contract'
import { applyWidgetCopy, getWidget, WidgetConflict } from './store'
import { parseWidgetSnapshot, syncedWidgetId, widgetKey } from './sync-contract'
import type { Widget } from './types'

function snapshot(app: Widget, part: Part) {
  if (part === 'project') return { versions: app.versions.map(item => ({ ...item, request: '' })) }
  if (part === 'data') return { state: app.state }
  return { requests: app.versions.map(({ version, createdAt, request }) => ({ version, createdAt, request })) }
}

export async function changeWidgetCopy(host: SyncHost, id: string, revision: number, part: Part, action: Action,
  remote: Summary | undefined, signal: AbortSignal) {
  const { scope } = host
  const app = await getWidget(scope, id)
  if (!app || app.revision !== revision || host.scope !== scope) throw new WidgetConflict()
  const value = action === 'start' || action === 'update' ? parseWidgetSnapshot(part, snapshot(app, part)) : undefined
  const result = await submitCopy(host, widgetKey(id), part, action, remote, value, signal, async () => {
    const current = await getWidget(scope, id)
    if (host.scope !== scope || current?.revision !== revision || JSON.stringify(current.sync) !== JSON.stringify(app.sync)) throw new WidgetConflict()
  })
  const sync = withLink(app.sync ?? {}, part, result.version, result.grant, result.digest)
  return applyWidgetCopy(scope, id, app, sync, signal)
}

export async function restoreWidgetCopy(host: SyncHost, remote: Summary, revision: number | undefined, signal: AbortSignal) {
  const id = syncedWidgetId(remote.projectId)
  if (!id || !remote.digest) throw new WidgetConflict()
  const { scope } = host
  const app = await getWidget(scope, id)
  if (scope !== host.scope || app?.revision !== revision || (!app && remote.part !== 'project')) throw new WidgetConflict()
  const value = await readCopy(host, remote, signal, parseWidgetSnapshot)
  const sync = withLink(app?.sync ?? {}, remote.part, remote.version, remote.grant, remote.digest)
  const state = 'state' in value ? value.state : app?.state ?? {}
  const versions = 'versions' in value ? value.versions : app!.versions
  const requests = 'requests' in value ? value.requests : app?.versions
  const restored = versions.map(item => {
    const original = requests?.find(row => row.version === item.version && row.createdAt === item.createdAt)
    return { ...item, request: original?.request ?? item.request }
  })
  if ('requests' in value && value.requests.some(row => !versions.some(item => item.version === row.version && item.createdAt === row.createdAt))) {
    throw new Error(t('请先接续相应的应用版本。', 'Restore the corresponding app versions first.'))
  }
  return applyWidgetCopy(scope, id, app, sync, signal, { versions: restored, state })
}

export async function syncWidgetChanges(host: SyncHost, id: string, signal: AbortSignal, allowRestore: boolean) {
  const { scope } = host
  const initial = await getWidget(scope, id)
  if (!initial?.sync || host.scope !== scope || !parts.some(part => initial.sync?.[part])) return
  const copies = await listCopies(host, signal, widgetKey(id))
  for (const part of parts) {
    const app = await getWidget(scope, id)
    if (host.scope !== scope) throw new WidgetConflict()
    const link = app?.sync?.[part]
    if (!app || !link || link.version !== initial.sync[part]?.version) continue
    const remote = copies.find(item => item.part === part)
    if (!remote?.grant || remote.grant !== link.grant) {
      await applyWidgetCopy(scope, id, app, withLink(app.sync!, part, 0, 0, ''), signal)
      continue
    }
    if (remote.version < link.version || (link.version === remote.version && link.digest !== remote.digest)) throw new WidgetConflict()
    const digest = await hash(parseWidgetSnapshot(part, snapshot(app, part)))
    if (host.scope !== scope) throw new WidgetConflict()
    if (digest === remote.digest) {
      if (remote.version !== link.version) {
        const next = withLink(app.sync!, part, remote.version, remote.grant, digest)
        await applyWidgetCopy(scope, id, app, next, signal)
      }
    } else if (remote.version === link.version) {
      await changeWidgetCopy(host, id, app.revision, part, 'update', remote, signal)
    } else if (allowRestore && digest === link.digest) {
      await restoreWidgetCopy(host, remote, app.revision, signal)
    } else throw new Error(t('其他设备有更新，请在「个人同步」中核对。', 'Review changes from another device in Personal sync.'))
  }
}
