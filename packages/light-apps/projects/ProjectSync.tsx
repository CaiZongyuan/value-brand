import { useEffect, useRef, useState } from 'react'
import { Confirm, useDirectoryBack } from '../../directory/Confirm'
import { Button, Modal } from '../../ui/controls'
import { getLocale, t } from '../../ui/i18n'
import { changeWidgetCopy, restoreWidgetCopy, syncWidgetChanges } from '../widgets/sync'
import { useWidgetSync } from '../widgets/useWidgetSync'
import { parseWidgetSnapshot, syncedWidgetId, widgetKey, type WidgetSnapshot } from '../widgets/sync-contract'
import type { Widget, WidgetHost } from '../widgets/types'
import type { ProjectRecord } from './contract'
import { failureText } from './developer'
import { clearLegacy, migrateFunctions, reviewLegacy, type LegacyFunctions } from './legacy-functions'
import type { ProjectSession } from './session'
import { ProjectConflict, subscribeData } from './storage'
import {
  changeCopy, listCopies, localCopy, readCopy, readSnapshot, restoreCopy, supportsSync, syncChanges,
  type LocalCopy, type SyncHost,
} from './sync'
import { parts, type Action, type Part, type Snapshot, type Summary, type SyncLinks } from './sync-contract'
import './sync.css'

function label(part: Part) {
  if (part === 'project') return t('应用版本', 'App versions')
  if (part === 'data') return t('使用记录', 'App data')
  return t('修改记录', 'Change history')
}

function contents(part: Part, widget = false) {
  if (widget) {
    if (part === 'project') return t('已保存的应用程序和历史版本', 'Saved app and earlier versions')
    if (part === 'data') return t('你在应用中填写和保存的内容', 'The entries saved in your app')
    return t('各个已保存版本的修改需求', 'Requests for saved versions')
  }
  if (part === 'project') return t('应用程序、草稿和历史版本', 'App code, draft and earlier versions')
  if (part === 'data') return t('状态、记录表、文件和本机函数数据', 'State, tables, files and local function data')
  return t('未发送的需求、开发对话和检查记录', 'Unsent request, development messages and test history')
}

function destination(host: SyncHost) {
  return host.server + ' · ' + t('仅本人', 'Only me')
}

function describeCopy(value: Snapshot | WidgetSnapshot) {
  if ('versions' in value) {
    const lines = value.versions.slice().reverse().map(item => {
      const version = 'project' in item ? item.number : item.version
      const title = 'project' in item ? item.project.title : item.title
      return title + ' · v' + version + ' · ' + new Date(item.createdAt).toLocaleString(getLocale())
    })
    if ('draft' in value) lines.unshift(t('草稿 · ', 'Draft · ') + value.draft.title)
    return lines.join('\n')
  }
  if ('requests' in value) return value.requests.map(item => 'v' + item.version + ' · ' + item.request).join('\n')
  if ('turns' in value) return [...value.turns.map(turn => turn.request), value.prompt].filter(Boolean).join('\n') || t('暂无记录', 'No entries')
  return JSON.stringify('data' in value ? value.data : value.state, null, 2)
}

function status(remote?: Summary) {
  if (!remote?.digest) return t('仅本机', 'Local only')
  return (remote.grant ? t('已开启', 'Enabled') : t('已暂停', 'Paused')) + ' · v' + remote.version + ' · ' +
    new Date(remote.updatedAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })
}

function useRequest() {
  const active = useRef<AbortController>(undefined)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  useEffect(() => () => active.current?.abort(), [])
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return
    const task = new AbortController()
    active.current = task
    setBusy(true)
    setIssue('')
    try { await action(task.signal) }
    catch (error) { if (!task.signal.aborted) setIssue(failureText(error)) }
    finally {
      active.current = undefined
      if (!task.signal.aborted) setBusy(false)
    }
  }
  return { run, busy, issue }
}

export function useProjectSync(host: WidgetHost, record: ProjectRecord, managing: boolean) {
  const [issue, setIssue] = useState('')
  const [pending, setPending] = useState(false)
  const enabled = supportsSync(host)
  const functions = record.versions.some(entry => Object.keys(entry.project.functions).length > 0)
  useEffect(() => {
    if (!host.server || !functions || managing) return
    let active = true
    void localCopy(host.scope, record.id).then(copy => {
      if (active) setPending(!!copy && !copy.data.localFunctions)
    }, error => { if (active) setIssue(failureText(error)) })
    return () => { active = false }
  }, [host.scope, host.server, functions, managing, record.id])
  useEffect(() => {
    if (managing || !supportsSync(host) || !record.revision) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        void syncChanges(host, record.id, signal, false).then(() => {
          if (!signal.aborted) setIssue('')
        }, error => {
          if (!signal.aborted) setIssue(t('已保存在本机。', 'Saved locally. ') + failureText(error))
        })
      }, 500)
    }
    const unsubscribe = subscribeData(host.scope, record.id, schedule)
    window.addEventListener('online', schedule)
    window.addEventListener('focus', schedule)
    schedule()
    return () => {
      controller.abort()
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener('online', schedule)
      window.removeEventListener('focus', schedule)
    }
  }, [host.scope, host.api, enabled, record.id, record.revision, managing])
  if (pending && functions) return t('旧函数待迁移，请在「管理应用」中核对数据和回执。', 'Review legacy data and receipts in Manage app to migrate functions.')
  return issue
}

export function ProjectSync({ host, session, home }: { host: WidgetHost; session: ProjectSession; home: () => void }) {
  const [local, setLocal] = useState<LocalCopy>()
  const [copies, setCopies] = useState<Summary[]>()
  const [preview, setPreview] = useState('')
  const [legacy, setLegacy] = useState<LegacyFunctions>()
  const { run, busy, issue } = useRequest()
  const record = session.read().record
  const functions = record.versions.some(entry => Object.keys(entry.project.functions).length > 0)
  if (!supportsSync(host)) return functions && host.server ? <small>{t('旧函数迁移需要登录支持个人同步的实例。',
    'Sign in to an instance with personal sync to migrate legacy functions.')}</small> : null
  const target = destination(host)
  const update = async (signal: AbortSignal) => {
    await session.flush()
    const current = await localCopy(host.scope, record.id)
    if (!current || current.record.revision !== session.read().record.revision || session.read().storageError) throw new ProjectConflict()
    setLocal(current)
    setPreview('')
    setCopies(await listCopies(host, signal, record.id))
  }
  const change = (part: Part, action: Action, remote?: Summary) => run(async signal => {
    await changeCopy(host, local!, part, action, remote, signal)
    await update(signal)
  })
  return <section className="project-sync">
    <div className="vb-actions">
      <Button disabled={busy} onClick={() => run(update)}>{copies ? t('刷新同步状态', 'Refresh sync status') : t('个人同步', 'Personal sync')}</Button>
      {functions && <Button disabled={busy} onClick={() => run(async signal => {
        await update(signal)
        setLegacy(await reviewLegacy(host, record.id, signal))
      })}>{t('核对旧函数数据', 'Review legacy functions')}</Button>}
    </div>
    {busy && <small role="status">{t('正在核对…', 'Checking…')}</small>}
    {issue && <p role="alert" className="vb-error">{issue}</p>}
    {copies && local && <>
      <small>{target}</small>
      {functions && !local.data.localFunctions && <p>{t('旧函数待迁移。请先核对状态与回执。', 'Legacy functions need migration. Review state and receipts first.')}</p>}
      {legacy && <section>
        <strong>{t('旧函数状态与回执', 'Legacy state and receipts')} · {legacy.functions.length}</strong>
        {local.data.localFunctions && <small role="status">{t('已启用本机函数', 'Local functions enabled')}</small>}
        <pre data-agent-hidden>{JSON.stringify(legacy.functions, null, 2)}</pre>
        <div className="vb-actions">
          {!local.data.localFunctions && <Confirm disabled={busy} label={t('移到本机', 'Migrate')} variant="primary"
            title={t('确认回执并启用本机函数', 'Confirm receipts and enable local functions')}
            detail={target + t('。将已核对的私人状态复制到本机，实例保留原记录。共享操作需单独接入业务接口。',
              '. Copy reviewed private state here and retain original records on the instance. Shared operations need a dedicated API.')}
            onConfirm={() => run(async signal => {
              await migrateFunctions(host, local.record, legacy.version, signal)
              await update(signal)
            })} />}
          {legacy.functions.length > 0 && <Confirm disabled={busy} label={t('清除旧数据', 'Erase legacy data')}
            title={t('清除此应用的旧函数数据和回执', 'Erase this app’s legacy data and receipts')}
            detail={target + t('。永久删除以上函数的实例状态和旧回执。', '. Permanently erase these functions’ instance state and receipts.')}
            onConfirm={() => run(async signal => {
              await clearLegacy(host, record.id, legacy.version, signal)
              setLegacy(await reviewLegacy(host, record.id, signal))
            })} />}
        </div>
      </section>}
      <SyncOptions copies={copies} links={local.links} busy={busy} target={target} change={change}
        inspect={remote => run(async signal => setPreview(describeCopy(await readSnapshot(host, remote, signal))))}
        restore={remote => run(async signal => {
          await restoreCopy(host, remote, local, signal)
          if (!signal.aborted) home()
        })} />
      {preview && <pre data-agent-hidden>{preview}</pre>}
    </>}
  </section>
}

function SyncOptions({ copies, links, busy, target, change, inspect, restore, widget = false }: {
  copies: Summary[]; links: SyncLinks; busy: boolean; target: string; widget?: boolean
  change: (part: Part, action: Action, remote?: Summary) => Promise<void>
  inspect: (remote: Summary) => Promise<void>; restore: (remote: Summary) => Promise<void>
}) {
  return <>
    {parts.map(part => {
      const remote = copies.find(item => item.part === part)
      const enabled = !!remote?.grant
      const linked = enabled && links[part]?.grant === remote.grant
      const name = label(part)
      const upload = enabled ? t('用本机内容更新', 'Upload local copy') : remote?.digest ? t('恢复同步', 'Resume sync') : t('开启同步', 'Enable sync')
      return <section key={part}>
        <strong>{name}</strong>
        <small>{contents(part, widget)}</small>
        <small>{status(remote)}{enabled && !linked && t(' · 本机未接续', ' · Not connected here')}</small>
        <div className="vb-actions">
          <Confirm disabled={busy} variant="primary" label={upload} title={upload + ' · ' + name}
            detail={contents(part, widget) + ' → ' + target + t('。用本机内容替换实例副本，后续更改将自动同步到本人的其他设备。',
              '. Replace the instance copy with local content and sync future changes across your devices.')}
            onConfirm={() => change(part, enabled ? 'update' : 'start', remote)} />
          {remote?.digest && <>
            <Button disabled={busy} aria-label={t('查看实例内容 · ', 'Inspect instance copy · ') + name}
              onClick={() => inspect(remote)}>
              {t('查看', 'Inspect')}</Button>
            <Confirm disabled={busy} variant="outline" label={t('收回本机', 'Restore here')} title={t('收回本机 · ', 'Restore here · ') + name}
              detail={target + ' · v' + remote.version + t('。以实例副本替换本机的', '. Replace local ') + contents(part, widget) +
                (enabled ? t('，并在此设备接续同步。', ' and connect this device.') : '。')}
              onConfirm={() => restore(remote)} />
            {enabled ? <Confirm disabled={busy} variant="outline" label={t('暂停', 'Pause')} title={t('暂停同步 · ', 'Pause sync · ') + name}
              detail={target + ' · v' + remote.version + t('。暂停所有设备的同步，保留实例副本，仍可收回本机。',
                '. Pause all devices and keep the instance copy available to restore.')}
              onConfirm={() => change(part, 'pause', remote)} />
              : <Confirm disabled={busy} label={t('清除', 'Erase')} title={t('清除实例副本 · ', 'Erase instance copy · ') + name}
                detail={target + ' · v' + remote.version + t('。永久清除实例上的', '. Permanently erase the instance copy of ') + contents(part, widget)}
                onConfirm={() => change(part, 'clear', remote)} />}
          </>}
        </div>
      </section>
    })}
  </>
}

export function WidgetSync({ host, app, disabled, reload }: {
  host: WidgetHost; app: Widget; disabled: boolean; reload: () => Promise<void>
}) {
  const [copies, setCopies] = useState<Summary[]>()
  const [preview, setPreview] = useState('')
  const { busy, issue, run } = useRequest()
  const close = () => { setCopies(undefined); setPreview('') }
  const syncIssue = useWidgetSync(host, app, busy || !!copies || disabled)
  useDirectoryBack(!!copies, close)
  if (!host.widgetSync || !supportsSync(host)) return null
  const target = destination(host)
  const title = t('个人同步', 'Personal sync')
  const update = async (signal: AbortSignal) => {
    setPreview('')
    setCopies(await listCopies(host, signal, widgetKey(app.id)))
  }
  return <>
    <Button disabled={busy || disabled} onClick={() => run(update)}>{title}</Button>
    {syncIssue && <p role="status">{syncIssue}</p>}
    {!copies && issue && <p role="alert" className="vb-error">{issue}</p>}
    {copies && <Modal title={title} onClose={close}>
      <section className="project-sync">
        <small>{target}</small>
        {issue && <p role="alert" className="vb-error">{issue}</p>}
        <SyncOptions widget copies={copies} links={app.sync ?? {}} busy={busy || disabled} target={target}
          change={(part, action, remote) => run(async signal => {
            await changeWidgetCopy(host, app.id, app.revision, part, action, remote, signal)
            await reload()
            await update(signal)
          })}
          inspect={remote => run(async signal => setPreview(describeCopy(await readCopy(host, remote, signal, parseWidgetSnapshot))))}
          restore={remote => run(async signal => {
            await restoreWidgetCopy(host, remote, app.revision, signal)
            await reload()
            close()
          })} />
        {preview && <pre data-agent-hidden>{preview}</pre>}
      </section>
    </Modal>}
  </>
}

export function SyncShelf({ host, ids, open, widgets = [], openWidget }: {
  host: WidgetHost; ids: string[]; open: (id: string, edit: boolean) => void
  widgets?: Widget[]; openWidget?: (widget: Widget) => void
}) {
  const [copies, setCopies] = useState<Summary[]>()
  const [issue, setIssue] = useState('')
  const task = useRequest()
  const syncedWidgets = host.widgetSync ? widgets.filter(item => item.sync && Object.keys(item.sync).length) : []
  const key = JSON.stringify([ids, syncedWidgets.map(item => item.id)])
  const enabled = supportsSync(host)
  useEffect(() => {
    if (!supportsSync(host) || copies) return
    const controller = new AbortController()
    const { signal } = controller
    const refresh = async () => {
      let error = ''
      for (const id of ids) {
        if (signal.aborted) return
        try { await syncChanges(host, id, signal, true) }
        catch (reason) { error = failureText(reason) }
      }
      for (const app of syncedWidgets) {
        if (signal.aborted) return
        try { await syncWidgetChanges(host, app.id, signal, true) }
        catch (reason) { error = failureText(reason) }
      }
      if (!signal.aborted) setIssue(error)
    }
    void refresh()
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [host.scope, host.api, key, enabled, copies])
  useDirectoryBack(!!copies, () => setCopies(undefined))
  if (!supportsSync(host)) return null
  const target = destination(host)
  const title = t('从其他设备接续应用', 'Continue an app from another device')
  const load = () => task.run(async signal => setCopies(await listCopies(host, signal)))
  return <>
    <Button disabled={task.busy} onClick={load}>{title}</Button>
    {issue && <small role="status">{issue}</small>}
    {!copies && task.issue && <p role="alert" className="vb-error">{task.issue}</p>}
    {copies && <Modal title={title} onClose={() => setCopies(undefined)}>
      <small>{target}</small>
      {task.issue && <p role="alert" className="vb-error">{task.issue}</p>}
      <Button disabled={task.busy} onClick={load}>{t('刷新列表', 'Refresh list')}</Button>
      {!copies.length && <p>{t('在原设备的「管理应用」中开启个人同步。', 'Enable personal sync in Manage app on the original device.')}</p>}
      <div className="project-sync">
        {[...new Set(copies.map(item => item.projectId))].map(id => {
          const widgetId = syncedWidgetId(id)
          if (widgetId && (!host.widgetSync || !openWidget)) return null
          const widget = widgets.find(item => item.id === widgetId)
          const items = copies.filter(item => item.projectId === id)
          const name = items.find(item => item.title)?.title ?? t('同步应用', 'Synced app')
          return <section key={id}>
            <strong>{name}</strong>
            {widgetId && !widget && !items.some(item => item.part === 'project') &&
              <small>{t('请在原设备先开启「应用版本」同步。', 'Sync app versions on the original device first.')}</small>}
            {widget ? <Button onClick={() => openWidget?.(widget)}>{t('打开本机应用', 'Open local app')}</Button>
              : ids.includes(id) ? <Button onClick={() => open(id, true)}>{t('打开本机应用', 'Open local app')}</Button>
              : items.map(item => <Confirm key={item.part} disabled={task.busy || (!!widgetId && item.part !== 'project')} variant="primary"
                label={label(item.part) + ' · ' + status(item)} title={t('接续', 'Restore') + ' · ' + name + ' · ' + label(item.part) + ' · ' + id}
                detail={target + ' → ' + contents(item.part, !!widgetId) + (item.grant ? t('。在本机继续同步此范围。', '. Sync this scope on this device.') : '') +
                  t('其他内容可从「个人同步」收回。', ' Restore other content in Personal sync.')}
                onConfirm={() => task.run(async signal => {
                  if (widgetId) {
                    const saved = await restoreWidgetCopy(host, item, undefined, signal)
                    if (!signal.aborted) openWidget?.(saved)
                    return
                  }
                  const saved = await restoreCopy(host, item, undefined, signal)
                  if (!signal.aborted) open(saved.id, true)
                })} />)}
          </section>
        })}
      </div>
    </Modal>}
  </>
}
