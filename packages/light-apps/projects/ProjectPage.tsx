import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { saveAttachment } from '../../../apps/mobile/bridge'
import { Confirm, useDirectoryBack } from '../../directory/Confirm'
import { Button, IconButton, Modal, Textarea } from '../../ui/controls'
import { ArrowLeft, Download, PencilLine, RefreshCcw, Settings2 } from '../../ui/icons'
import { t, useLocale } from '../../ui/i18n'
import type { ModelSetupProps, WidgetHost } from '../widgets/types'
import { useApprovals } from './approvals'
import type { BuildResult, ProjectKind, ProjectRecord, ProjectVersion } from './contract'
import { failureText } from './developer'
import { kindName, projectKey } from './library'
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
      else setError(t('工程已移除。', 'Project removed.'))
    }).catch(reason => { if (active) setError(failureText(reason)) })
    return () => { active = false }
  }, [host.scope, id])
  if (error) return <section className="widget-page"><p role="alert">{error}</p><Button onClick={home}>{t('返回应用', 'Back to apps')}</Button></section>
  if (!session) return <p role="status">{t('正在打开工程…', 'Opening project…')}</p>
  return <Workspace {...props} session={session} />
}

function Workspace({ session, host, edit, home, modelSetup, onDevelopment }: OpenProps & { session: ProjectSession }) {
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
  return <section className="project-page">
    <header className="project-topbar">
      <IconButton aria-label={t('返回应用', 'Back to apps')} onClick={() => void back()} disabled={!!saving}><ArrowLeft /></IconButton>
      <div><small>{kindName(record.draft.kind)}{!studio && ' · v' + installed.number}</small>
        <h1>{title}</h1></div>
      {!studio && <Button variant="ghost" onClick={() => setEditing(true)}><PencilLine />{t('开发与版本', 'Edit & versions')}</Button>}
      <IconButton aria-label={t('管理工程', 'Manage project')} disabled={busy || !record.revision}
        onClick={() => { setProblem(''); showManage(true) }}><Settings2 /></IconButton>
    </header>
    {studio ? <ProjectStudio host={host} modelSetup={modelSetup} session={session} home={() => void back()}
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
  return <Modal title={t('管理工程', 'Manage project')} onClose={close}>
    <p>{record.draft.title} · {t('保存在本机', 'Stored on this device')}</p>
    <small>{t('备份包含源码、开发对话、版本、应用数据和文件。', 'Backups contain source, development messages, versions, data and files.')}</small>
    <div className="vb-actions">
      <Button onClick={() => void download()} data-agent-confirm={t('导出工程和本机数据', 'Export project and local data')}>
        <Download />{t('导出工程', 'Export project')}</Button>
      {host.serverFunctions && record.versions.some(version => Object.keys(version.project.functions).length > 0) &&
        <Confirm label={t('清除服务器数据', 'Clear server data')} title={t('清除此工程的服务器函数数据', 'Clear this project’s server data')}
          detail={t('清除当前账号下的函数状态和回执，操作不可撤销。', 'Erase your function state and receipts permanently.')} disabled={false}
          onConfirm={async () => {
            try { await clearFunctions(host, record.id); setNotice(t('已清除服务器数据。', 'Server data cleared.')) }
            catch (reason) { report(failureText(reason)) }
          }} />}
      {session.read().storageError && <Confirm label={t('放弃修改', 'Discard changes')} title={t('放弃未保存的修改并返回', 'Discard unsaved changes and leave')}
        detail={t('只保留上次成功保存的内容。', 'Only the last saved copy will be kept.')} disabled={false} onConfirm={async () => home()} />}
      <Confirm label={t('删除工程', 'Delete project')} title={t('删除本机工程', 'Delete local project')} disabled={!record.revision || !!session.read().storageError}
        detail={t('永久删除本机的源码、所有版本、开发记录和应用数据。服务器函数数据请先单独清除。',
          'Permanently delete local source, versions, development history and data. Clear server data separately first.')} onConfirm={remove} />
    </div>
    {copy && <Textarea aria-label={t('复制工程备份', 'Copy project backup')} readOnly value={copy} data-agent-hidden rows={6}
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
