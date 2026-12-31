import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { saveAttachment } from '../../../apps/mobile/bridge'
import { Confirm } from '../../directory/Confirm'
import { Button, Textarea } from '../../ui/controls'
import { getLocale, t, useLocale } from '../../ui/i18n'
import { ArrowLeft, ChevronRight, Download, FileText, PencilLine, Settings2, Sparkles, UsersRound, Clock3 } from '../../ui/icons'
import { LocalApps } from '../view'
import type { LocalList } from '../store'
import { exportWidget, getWidget, importWidget, listWidgets, removeWidget, saveWidgetState, subscribeWidgets } from './store'
import { forgetTopic, useDevelopmentTopics } from './topics'
import { projectId, ProjectShelf, useProjects } from '../projects/library'
import { appKind } from '../projects/protocol'
import { importProject } from '../projects/store'
import type { ProjectKind } from '../projects/contract'
import type { ModelSetupProps, Widget, WidgetDeveloper, WidgetHost, WidgetState } from './types'
import './widgets.css'

const Studio = lazy(async () => ({ default: (await import('./Studio')).Studio }))
const ProjectPage = lazy(async () => ({ default: (await import('../projects/ProjectPage')).ProjectPage }))
const Runtime = lazy(async () => ({ default: (await import('./Runtime')).Runtime }))
const WidgetSync = lazy(async () => ({ default: (await import('../projects/ProjectSync')).WidgetSync }))
const Spaces = lazy(async () => ({ default: (await import('../Spaces.tsx')).Spaces }))
const CreateSpace = lazy(async () => ({ default: (await import('../Spaces.tsx')).CreateSpace }))
const Plugins = lazy(async () => ({ default: (await import('./Plugins')).Plugins }))
const Watches = lazy(async () => ({ default: (await import('../watches/view')).Watches }))

type Page = { kind: 'home' | 'plugins' | 'watches' } | { kind: 'spaces'; id?: string }
  | { kind: 'run'; value: Widget } | { kind: 'build'; id?: string; value?: Widget; request?: string }
  | { kind: 'resume'; id: string }
  | { kind: 'project'; id?: string; create?: ProjectKind; prompt?: string; edit: boolean; submitted?: boolean; example?: boolean; connection?: WidgetDeveloper }

export type HubProps = {
  host: WidgetHost
  modelSetup?: ComponentType<ModelSetupProps>
  onShare?: (list: LocalList) => void
  revision?: number
  initialPrompt?: string
  submitted?: boolean
  onCreate?: () => void
  returnToChat?: () => void
  initialTopic?: string
  onDevelopment?: (id?: string) => void
}

function problem(error: unknown) {
  return error instanceof Error ? error.message : t('无法打开轻应用，请重试。', 'Could not open app. Try again.')
}

function Installed({ host, initial, edit, share, close }: {
  host: WidgetHost
  initial: Widget
  edit: (base: Widget) => void
  share?: (base: Widget) => void
  close: () => void
}) {
  const [app, setApp] = useState(initial)
  const latest = useRef(initial)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [backup, setBackup] = useState('')
  const version = app.versions.at(-1)!
  const [updated, setUpdated] = useState(0)
  const savingLocal = useRef(false)
  useEffect(() => {
    function back(event: Event) {
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!saving) close()
    }
    window.addEventListener('value-brand-back', back, true)
    return () => window.removeEventListener('value-brand-back', back, true)
  }, [saving, close])
  useEffect(() => {
    let active = true
    const check = () => {
      if (savingLocal.current) return
      void getWidget(host.scope, initial.id).then(next => {
        if (!active || savingLocal.current) return
        if (!next || next.revision > latest.current.revision) setConflict(true)
      }).catch(reason => { if (active) setError(problem(reason)) })
    }
    const unsubscribe = subscribeWidgets(host.scope, check)
    window.addEventListener('focus', check)
    return () => { active = false; unsubscribe(); window.removeEventListener('focus', check) }
  }, [host.scope, initial.id])

  async function commit(state: WidgetState) {
    savingLocal.current = true
    try {
      const saved = await saveWidgetState(host.scope, latest.current, state)
      latest.current = saved
      setApp(saved)
    } catch (error) {
      setConflict(true)
      throw error
    } finally { savingLocal.current = false }
  }
  async function refresh() {
    try {
      const next = await getWidget(host.scope, initial.id)
      if (!next) return close()
      latest.current = next
      setApp(next)
      setUpdated(n => n + 1)
      setConflict(false)
      setError('')
    } catch (reason) { setError(problem(reason)) }
  }
  async function download() {
    try {
      const raw = exportWidget(app)
      try {
        await saveAttachment(new Blob([raw], { type: 'application/json' }), 'widget-' + app.id + '.json')
      } catch { setBackup(raw) }
    } catch (reason) { setError(problem(reason)) }
  }
  async function remove() {
    try {
      await removeWidget(host.scope, app)
      try { forgetTopic(host.scope, app.id) } catch { /* Local drafts may be disabled. */ }
      close()
    }
    catch (reason) { setError(problem(reason)) }
  }
  return <section className="widget-page">
    <header className="widget-actions">
      <Button variant="ghost" onClick={close} disabled={saving}><ArrowLeft />{t('返回应用', 'Back to apps')}</Button>
      <Button disabled={saving || conflict} onClick={() => edit(app)}><PencilLine />{t('让助手修改', 'Ask for changes')}</Button>
    </header>
    <h1>{version.title}</h1>
    {saving && <small role="status">{t('正在保存…', 'Saving…')}</small>}
    {conflict && <div role="alert">{t('清单或应用在别处有更改，请重新载入。', 'The app changed elsewhere. Reload to continue.')}
      <Button onClick={refresh}>{t('载入最新版本', 'Load latest version')}</Button>
    </div>}
    {error && <p role="alert" className="vb-error">{error}</p>}
    <Runtime key={updated} host={host} id={app.id} title={version.title} html={version.html} state={app.state}
      readOnly={conflict} commit={commit} onBusy={setSaving} />
    <footer className="widget-actions">
      {host.widgetSync && <Suspense><WidgetSync host={host} app={app} disabled={saving || conflict} reload={refresh} /></Suspense>}
      {share && <Button onClick={() => share(app)} disabled={saving || conflict}><UsersRound />{t('创建协作空间', 'Create shared space')}</Button>}
      <Button onClick={download} disabled={saving} data-agent-confirm={t('导出源码、版本和本机数据', 'Export source, versions and local data')}>
        <Download />{t('导出应用', 'Export app')}
      </Button>
      <Confirm label={t('删除应用', 'Delete app')} title={t('删除应用「' + version.title + '」', 'Delete app “' + version.title + '”')}
        detail={t('将永久删除这台设备上的应用、数据和版本记录。', 'Permanently delete this app, its data and history from this device.')}
        disabled={saving || conflict} onConfirm={remove} />
    </footer>
    {backup && <Textarea data-agent-hidden rows={5} readOnly value={backup} aria-label={t('复制应用备份', 'Copy app backup')}
      onFocus={event => event.currentTarget.select()} />}
  </section>
}

export function Hub({ host, revision = 0, onShare, initialPrompt, initialTopic, submitted, onCreate, returnToChat, onDevelopment, modelSetup }: HubProps) {
  useLocale()
  const { api, userId, server, scope } = host
  const [page, setPage] = useState<Page>(() => {
    if (initialTopic && projectId(initialTopic)) return { kind: 'project', id: projectId(initialTopic), edit: true }
    if (initialTopic) return { kind: 'resume', id: initialTopic }
    const create = initialPrompt && appKind(initialPrompt)
    if (create && (host.projectDeveloper || host.server || !host.develop)) {
      return { kind: 'project', create, edit: true, submitted, prompt: initialPrompt?.replace(/^\/(web|react|plugin)\b\s*/i, '') }
    }
    if (initialPrompt !== undefined) return { kind: 'build', request: initialPrompt }
    return { kind: 'home' }
  })
  const topics = useDevelopmentTopics(scope)
  const projects = useProjects(scope)
  const drafts = topics.filter(topic => !topic.version)
  const projectDrafts = projects.records.filter(record => !record.version)
  const hasDrafts = !!(drafts.length || projectDrafts.length)
  const [widgets, setWidgets] = useState<Widget[]>([])
  const savedApps: { id: string; title: string; updatedAt: number; widget?: Widget }[] = [
    ...widgets.map(widget => ({ id: widget.id, title: widget.versions.at(-1)!.title, updatedAt: widget.updatedAt, widget })),
    ...projects.records.filter(item => item.version).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
  ].sort((a, b) => b.updatedAt - a.updatedAt)
  const [error, setError] = useState('')
  const [copy, setCopy] = useState<LocalList | Widget>()
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (page.kind !== 'resume') return
    let active = true
    void getWidget(scope, page.id).then(value => {
      if (active) setPage({ kind: 'build', value, id: page.id })
    }).catch(reason => {
      if (!active) return
      setPage({ kind: 'home' })
      setError(problem(reason))
    })
    return () => { active = false }
  }, [page, scope])
  useEffect(() => {
    if (page.kind !== 'home') return
    let generation = 0
    const refresh = () => {
      const request = ++generation
      void listWidgets(scope).then(values => {
        if (request === generation) {
          setWidgets(values)
          setError('')
        }
      }).catch(reason => { if (request === generation) setError(problem(reason)) })
    }
    const unsubscribe = subscribeWidgets(scope, refresh)
    refresh()
    window.addEventListener('focus', refresh)
    return () => { generation++; unsubscribe(); window.removeEventListener('focus', refresh) }
  }, [scope, page])
  const home = () => setPage({ kind: 'home' })
  const openProject = (create: ProjectKind, goal: string, example?: boolean, connection?: WidgetDeveloper) => {
    setPage({ kind: 'project', create, edit: true, prompt: goal, submitted: !!goal, example, connection })
  }
  const open = (value: Widget) => setPage({ kind: 'run', value })
  const collaborate = api && server && userId && host.collaborative ? (source: LocalList | Widget) => setCopy(source) : undefined

  async function install(raw: string) {
    if (JSON.parse(raw)?.type === 'fioly-project') {
      const project = await importProject(scope, raw)
      if (mounted.current) setPage({ kind: 'project', id: project.id, edit: true })
      return
    }
    const app = await importWidget(scope, raw)
    if (mounted.current) open(app)
  }

  function content() {
    if (page.kind === 'project') return <ProjectPage modelSetup={modelSetup} onDevelopment={onDevelopment}
      host={page.connection ? { ...host, ...page.connection } : host}
      id={page.id} create={page.create} prompt={page.prompt} edit={page.edit} submitted={page.submitted} example={page.example}
      home={returnToChat ?? home} />
    if (page.kind === 'resume') return <p role="status">{t('正在打开对话…', 'Opening chat…')}</p>
    if (page.kind === 'build') {
      const base = page.value
      return <Studio host={host} base={base} prompt={page.request} topicId={page.id} onDevelopment={onDevelopment} modelSetup={modelSetup}
        submitted={submitted} openProject={openProject} onPublished={open} onClose={() => base ? open(base) : (returnToChat ?? home)()} />
    }
    if (page.kind === 'run') return <Installed host={host} initial={page.value} share={collaborate}
      edit={value => setPage({ kind: 'build', value })} close={returnToChat ?? home} />
    if (page.kind === 'plugins') return <Plugins host={host} onClose={home} />
    if (page.kind === 'watches' && api && server) return <Watches api={api} server={server} revision={revision} onClose={home} />
    if (page.kind === 'spaces' && api && userId) return <Spaces api={api} userId={userId} revision={revision} initialId={page.id}
      onClose={home} renderWidget={input => <Runtime key={input.id} {...input} />} />
    return <LocalApps scope={scope} onShare={onShare} onCollaborate={collaborate}
      hasWidgets={!!widgets.length || !!drafts.length || !!projects.records.length}
      onImportWidget={install} modalOpen={!!copy}
      actions={<Button variant="primary" onClick={onCreate ?? (() => setPage({ kind: 'build' }))}><Sparkles />{t('创建应用', 'Create app')}</Button>}
      tools={<div className="widget-tools">
          {collaborate && <Button variant="ghost" onClick={() => setPage({ kind: 'spaces' })}><UsersRound />{t('协作空间', 'Shared spaces')}</Button>}
          <Button variant="ghost" onClick={() => setPage({ kind: 'plugins' })}><Settings2 />{t('应用插件', 'App plugins')}</Button>
          {host.watches && <Button variant="ghost" onClick={() => setPage({ kind: 'watches' })}><Clock3 />{t('查价任务', 'Price watches')}</Button>}
        </div>}
      widgets={<>
        {(error || projects.error) && <p role="alert" className="vb-error">{error || projects.error}</p>}
        <ProjectShelf host={host} records={projects.records} widgets={widgets} openWidget={open}
          open={(id, edit) => setPage({ kind: 'project', id, edit })} />
        {hasDrafts && <h2>{t('草稿', 'Drafts')}</h2>}
        {projectDrafts.map(record => <Button key={record.id} variant="plain" className="local-row"
          onClick={() => setPage({kind: 'project', id: record.id, edit: true})}>
          <Sparkles /><span><strong>{record.draftTitle}</strong><small>{record.working ? t('制作中…', 'Working…') : t('继续对话', 'Continue chat')}</small></span><ChevronRight />
        </Button>)}
        {drafts.map(topic => <div key={topic.id} className="dev-draft">
          <Button variant="plain" className="local-row" onClick={() => setPage({ kind: 'resume', id: topic.id })}
            aria-label={t('继续开发「' + topic.title + '」', 'Continue building “' + topic.title + '”')}>
            <Sparkles /><span><strong>{topic.title}</strong><small>{topic.working ? t('制作中…', 'Working…') : t('本机草稿', 'Local draft')}</small></span><ChevronRight />
          </Button>
          <Confirm label={t('删除', 'Delete')} title={t('删除草稿「' + topic.title + '」', 'Delete draft “' + topic.title + '”')}
            detail={t('将删除这个话题的草稿和开发对话。', 'This deletes the draft and its development conversation.')}
            disabled={topic.working} onConfirm={async () => { forgetTopic(scope, topic.id) }} />
        </div>)}
        {savedApps.length > 0 && hasDrafts && <h2>{t('已保存', 'Saved')}</h2>}
        {savedApps.map(item => <Button key={item.id} variant="plain" className="local-row"
          onClick={() => item.widget ? open(item.widget) : setPage({ kind: 'project', id: item.id, edit: false })}
          aria-label={t('打开应用「' + item.title + '」', 'Open app “' + item.title + '”')}>
          <FileText /><span><strong>{item.title}</strong><small>{new Date(item.updatedAt).toLocaleString(getLocale(), {dateStyle:'medium',timeStyle:'short'})}</small></span><ChevronRight />
        </Button>)}
      </>} />
  }

  return <Suspense fallback={<p className="vb-loading" role="status">{t('正在加载…', 'Loading…')}</p>}>
    {content()}
    {copy && api && server && <CreateSpace api={api} server={server} source={copy}
      onClose={() => setCopy(undefined)} onCreated={id => { setCopy(undefined); setPage({ kind: 'spaces', id }) }} />}
  </Suspense>
}
