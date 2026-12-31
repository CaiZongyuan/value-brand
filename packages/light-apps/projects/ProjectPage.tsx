import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { saveAttachment } from '../../../apps/mobile/bridge'
import { Confirm, useDirectoryBack } from '../../directory/Confirm'
import { Button, IconButton, Modal, Textarea } from '../../ui/controls'
import { ArrowLeft, Download, PencilLine, RefreshCcw, Settings2 } from '../../ui/icons'
import { t, useLocale } from '../../ui/i18n'
import type { ModelSetupProps, WidgetHost } from '../widgets/types'
import { useApprovals } from './approvals'
import type { BuildResult, ProjectKind, ProjectRecord, ProjectVersion } from './contract'
import { failureText } from './developer'
import { projectKey } from './library'
import { applicationCalls, clearFunctions } from './operations'
import { buildProject } from './runner'
import { emptyProject, openSession, type ProjectSession } from './session'
import { deleteProject, exportProject, getProject } from './store'
import { ProjectStudio } from './ProjectStudio'
import { PluginConsole, Surface } from './Surface'
import './project.css'

export type ProjectProps = {
  host: WidgetHost
  modelSetup?: ComponentType<ModelSetupProps>
  onDevelopment?: (id?: string) => void
  example?: boolean
  submitted?: boolean
  manage?: ReactNode
  home: () => void
}

type OpenProps = ProjectProps & { id?: string; create?: ProjectKind; prompt?: string; edit: boolean }

export function ProjectPage(props: OpenProps) {
  useLocale()
  const { id, create, prompt, home, host } = props
  const [session, setSession] = useState(() => create ? openSession(host.scope, emptyProject(create, prompt ?? '')) : undefined)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!id) return
    let active = true
    void getProject(host.scope, id).then(record => {
      if (!active) return
      if (record) setSession(openSession(host.scope, record))
      else setError(t('应用已移除。', 'Project removed.'))
    }).catch(reason => { if (active) setError(failureText(reason)) })
    return () => { active = false }
  }, [host.scope, id])
  if (error) return <section className="widget-page"><p role="alert">{error}</p><Button onClick={home}>{t('返回应用', 'Back to apps')}</Button></section>
  if (!session) return <p role="status">{t('正在打开应用…', 'Opening project…')}</p>
  return <Workspace {...props} session={session} />
}

function Workspace({ session, host, edit, home, modelSetup, onDevelopment, example, submitted }: OpenProps & { session: ProjectSession }) {
  const [editing, setEditing] = useState(edit)
  const [manage, showManage] = useState(false)
  const { record, working, saving } = useSyncExternalStore(session.subscribe, session.read)
  const installed = record.versions.at(-1)
  const studio = editing || !installed
  const busy = working || !!saving
  const title = studio ? record.draft.title : installed.project.title
  const [problem, setProblem] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    void session.flush()
    return () => { mounted.current = false; void session.flush() }
  }, [session])
  useEffect(() => {
    if (!studio) return
    onDevelopment?.(projectKey(record.id))
    return () => onDevelopment?.()
  }, [studio, onDevelopment, record.id])
  async function back() {
    if (saving) return
    if (manage) return showManage(false)
    if (!working) {
      await session.flush()
      if (!mounted.current) return
      const error = session.read().storageError
      if (error) {
        setProblem(error)
        showManage(true)
        return
      }
    }
    home()
  }
  useDirectoryBack(!studio && !manage, () => void back())
  const settings = <IconButton aria-label={t('管理应用', 'Manage app')} disabled={busy || !record.revision}
    onClick={() => { setProblem(''); showManage(true) }}><Settings2 /></IconButton>
  return <section className="project-page">
    {!studio && <header className="project-topbar">
      <IconButton aria-label={t('返回应用', 'Back to apps')} onClick={() => void back()} disabled={!!saving}><ArrowLeft /></IconButton>
      <div><h1>{title}</h1></div>
      <Button variant="ghost" onClick={() => setEditing(true)}><PencilLine />{t('让助手修改', 'Ask for changes')}</Button>
      {settings}
    </header>}
    {studio ? <ProjectStudio host={host} modelSetup={modelSetup} session={session} home={() => void back()}
      example={example} submitted={submitted} manage={record.revision ? settings : undefined}
      published={() => { if (mounted.current) setEditing(false) }} />
      : <Published host={host} id={record.id} version={installed} />}
    {manage && <Management record={record} session={session} host={host} close={() => showManage(false)}
      error={problem} report={setProblem} home={home} />}
  </section>
}

function Management({ session, host, record, close, error, report, home }: {
  session: ProjectSession; host: WidgetHost; record: ProjectRecord; close: () => void
  error: string; report: (text: string) => void; home: () => void
}) {
  const [copy, setCopy] = useState('')
  const [notice, setNotice] = useState('')
  useDirectoryBack(true, close)
  async function download() {
    report('')
    try {
      await session.flush()
      if (session.read().storageError) throw new Error(session.read().storageError)
      const json = await exportProject(host.scope, session.read().record)
      try { await saveAttachment(new Blob([json], { type: 'application/json' }), 'fioly-' + record.id + '.json') }
      catch { setCopy(json) }
    } catch (reason) { report(failureText(reason)) }
  }
  async function remove() {
    try {
      await session.flush()
      await deleteProject(host.scope, session.read().record)
      home()
    } catch (reason) { report(failureText(reason)) }
  }
  return <Modal title={t('管理应用', 'Manage app')} onClose={close}>
    <p>{record.draft.title} · {t('保存在本机', 'Stored on this device')}</p>
    <small>{t('备份包含应用、修改记录和你保存的内容。', 'Backups include the app, changes and your saved content.')}</small>
    <div className="vb-actions">
      <Button onClick={() => void download()} data-agent-confirm={t('导出备份和本机数据', 'Export backup and local data')}>
        <Download />{t('导出备份', 'Export backup')}</Button>
      {host.serverFunctions && record.versions.some(version => Object.keys(version.project.functions).length > 0) &&
        <Confirm label={t('清除服务器数据', 'Clear server data')} title={t('清除此应用的云端数据', 'Clear this project’s server data')}
          detail={t('清除当前账号保存的云端记录，操作不可撤销。', 'Erase your function state and receipts permanently.')} disabled={false}
          onConfirm={async () => {
            try { await clearFunctions(host, record.id); setNotice(t('已清除服务器数据。', 'Server data cleared.')) }
            catch (reason) { report(failureText(reason)) }
          }} />}
      {session.read().storageError && <Confirm label={t('放弃修改', 'Discard changes')} title={t('放弃未保存的修改并返回', 'Discard unsaved changes and leave')}
        detail={t('只保留上次成功保存的内容。', 'Only the last saved copy will be kept.')} disabled={false} onConfirm={async () => home()} />}
      <Confirm label={t('删除应用', 'Delete app')} title={t('删除本机应用', 'Delete local project')} disabled={!record.revision || !!session.read().storageError}
        detail={t('永久删除本机的全部版本、对话和使用记录。',
          'Permanently delete this app, its versions and local data.')} onConfirm={remove} />
    </div>
    {copy && <Textarea aria-label={t('复制备份', 'Copy project backup')} readOnly value={copy} data-agent-hidden rows={6}
      onFocus={event => event.currentTarget.select()} />}
    {error && <p role="alert" className="vb-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </Modal>
}

function Published({ host, id, version }: { host: WidgetHost; id: string; version: ProjectVersion }) {
  const approval = useApprovals()
  const [build, setBuild] = useState<BuildResult>()
  const [issue, setIssue] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (version.project.kind === 'plugin') return
    const task = new AbortController()
    const { signal } = task
    setBuild(undefined)
    setIssue('')
    buildProject(version.project, version.lock, approval.approve, signal).then(output => {
      if (!signal.aborted) setBuild(output)
    }).catch(reason => { if (!signal.aborted) setIssue(failureText(reason)) })
    return () => task.abort()
  }, [version, attempt])
  if (version.project.kind === 'plugin') return <PluginConsole project={version.project} installed={{scope: host.scope, id, version}} />
  return <div className="project-installed">
    {issue ? <div role="alert" className="vb-error">{issue}<Button onClick={() => retry(n => n + 1)}>
      <RefreshCcw />{t('重新加载', 'Reload')}</Button></div>
      : build ? <Surface html={build.html} preview={false} requests={signal => applicationCalls(host, id, version, approval, signal)} />
        : <p role="status">{t('正在本机准备应用…', 'Preparing the app on this device…')}</p>}
    {approval.modal}
  </div>
}
