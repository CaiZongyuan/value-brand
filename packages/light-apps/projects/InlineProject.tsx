import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from '../../ui/controls'
import { Check, ChevronDown, Square } from '../../ui/icons'
import { t, useLocale } from '../../ui/i18n'
import { appSummary, asksAboutApp } from '../app-chat'
import type { WidgetHost } from '../widgets/types'
import { useExpandedPreview } from '../widgets/useExpandedPreview'
import { useApprovals } from './approvals'
import type { Project } from './contract'
import { Published } from './ProjectPage'
import { useProjectSync } from './ProjectSync'
import { ProjectPreview, projectReply } from './ProjectStudio'
import { isStarter, openSession, type ProjectSession } from './session'
import { getProject, subscribeProjects } from './store'
import './inline-project.css'

type Props = {
  host: WidgetHost
  id: string
  request: string
  action: 'create' | 'revise' | 'ask' | 'use'
  pending: boolean
  resolve: (accepted: boolean) => void
  open: () => void
}

export function InlineProject(props: Props) {
  useLocale()
  const { host, id, action, request } = props
  const [attempt, retry] = useState(0)
  return <LocalProject key={JSON.stringify([host.scope, id, action, request, attempt])} {...props}
    reload={() => retry(value => value + 1)} />
}

function LocalProject(props: Props & { reload: () => void }) {
  const { host: { scope }, id } = props
  const [session, setSession] = useState<ProjectSession>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current: ProjectSession | undefined
    let sequence = 0
    async function refresh() {
      const load = ++sequence
      if (current?.read().working || current?.read().saving) return
      try {
        const record = await getProject(scope, id)
        if (load !== sequence) return
        if (!record) {
          current = undefined
          setSession(undefined)
          setFailed(true)
          return
        }
        if (current && current.read().record.revision >= record.revision) return
        current = openSession(scope, record)
        setSession(current)
        setFailed(false)
      } catch { if (load === sequence) setFailed(true) }
    }
    const unsubscribe = subscribeProjects(scope, refresh)
    void refresh()
    return () => { sequence++; unsubscribe() }
  }, [scope, id])
  if (failed) return <div className="inline-project" role="alert">
    {t('无法在这台设备上打开应用。', 'Could not open the app on this device.')}
    <Button onClick={props.reload}>{t('重新打开', 'Reopen')}</Button>
  </div>
  if (!session) return <p role="status">{t('正在打开应用…', 'Opening app…')}</p>
  return <Card {...props} session={session} />
}

function Card({ host, id, request, action, pending, resolve, open, session, reload }: Props & {
  session: ProjectSession; reload: () => void
}) {
  const { record, working, saving, checked, storageError, error } = useSyncExternalStore(session.subscribe, session.read)
  const { draft, versions, turns } = record
  const current = versions.at(-1)
  const last = turns.at(-1)
  const blank = isStarter(draft)
  const changed = useMemo(() => !current || JSON.stringify(current.project) !== JSON.stringify(draft), [current, draft])
  const approval = useApprovals()
  const syncIssue = useProjectSync(host, record, false)
  const [expanded, expand] = useExpandedPreview()
  const [decision, decide] = useState<boolean>()
  const [failed, setFailed] = useState<Project>()
  const using = action === 'use'
  const ask = action === 'ask'
  const waiting = !using && pending && decision === undefined
  const active = !using && !waiting && decision !== false
  const goal = request.trim()
  const turn = active ? turns.findLast(item => item.request === goal) : undefined
  const retry = active && !working && turn === last && (turn?.status === 'failed' || turn?.status === 'stopped' ||
    (action === 'create' && blank && !last && !current))
  const preview = (active || (using && !current)) && !blank && changed && last?.status === 'ready' && !working
  const unavailable = preview && failed === draft
  const opening = preview && !checked && !unavailable
  const live = !waiting && !preview ? current : undefined
  const visible = !!live || (preview && !!checked && !unavailable)
  const title = live ? live.project.title : blank ? t('新应用', 'New app') : draft.title
  const model = ask ? host.model : host.projectDeveloper
  const recipient = host.modelLabel || host.server || t('当前助手', 'your assistant')
  const send = ask ? t('发送并询问', 'Send question') : action === 'revise' ? t('发送并修改', 'Send and revise') : t('继续制作', 'Continue')
  const save = current ? t('保存修改', 'Save changes') : t('保存到应用', 'Save to apps')

  useEffect(() => {
    if (!opening) return
    const task = new AbortController()
    void session.reopenPreview(approval.approve, task.signal).catch(() => {
      if (!task.signal.aborted) setFailed(draft)
    })
    return () => task.abort()
  }, [opening, session, draft])

  function respond(accepted: boolean) {
    if (waiting) {
      resolve(accepted)
      decide(accepted)
    }
    if (!accepted || !model || working || saving || storageError) return
    session.write(request)
    void session.run(approval.approve, { model, ask: ask ? host.model : undefined })
  }

  const canSend = model && !!goal && (!ask || (!blank && asksAboutApp(goal)))
  const materials = ask ? t('问题和当前应用的程序', 'Your question and the current program')
    : blank ? t('这次需求', 'Your request')
    : t('这次需求、当前程序和最近最多三条制作需求', 'Your request, the current program and up to three recent requests')
  const summary = preview && turn === last && appSummary(turn?.summary)
  const response = turn?.answer || summary
  return <>
    {expanded && visible && response && <p className="vb-plain" dir="auto">{response}</p>}
    <section className="inline-project" aria-label={title} data-expanded={expanded && visible || undefined}>
      <header>
        <strong dir="auto">{title}</strong>
        {preview && current && <small>{t('新版试用', 'Preview update')}</small>}
        {live && turn?.version === live.number && <small role="status">{t('已保存到应用', 'Saved to apps')}</small>}
        {visible && <Button variant="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? t('收起', 'Collapse') : t('展开', 'Expand')}<ChevronDown size={16} />
        </Button>}
      </header>
      {!using && working && last?.status === 'running' && <div className="inline-project-actions">
        <span role="status" className="vb-working">{projectReply(last).answer}</span>
        <Button onClick={() => session.stop()}><Square size={14} />{t('停止', 'Stop')}</Button>
      </div>}
      {retry && <p role={turn?.status === 'failed' ? 'alert' : 'status'}>
        {turn ? projectReply(turn).answer : t('制作还没完成，可以继续。', 'Your app is unfinished. You can resume now.')}
      </p>}
      {(waiting || retry) && <>
        {canSend ? <small>{materials}{' → '}<bdi>{recipient}</bdi>
          {t('。使用记录留在本机。', '. Your records stay on this device.')}
          {!ask && t(' 自动修正一次可能额外计费。', ' One automatic repair may cost extra.')}
        </small> : <small>{t('请打开应用对话，连接助手后继续。', 'Open the app chat and connect your assistant to continue.')}</small>}
        <div className="inline-project-actions">
          {canSend && <Button variant="primary" disabled={working || saving || !!storageError}
            data-agent-confirm={materials + ' → ' + recipient} onClick={() => respond(true)}>
            {retry ? t('重试', 'Retry') : send}
          </Button>}
          {waiting && <Button onClick={() => respond(false)}>{t('取消', 'Cancel')}</Button>}
        </div>
      </>}
      {decision === false && <small role="status">{t('已取消。', 'Canceled.')}</small>}
      {response && !expanded && <p className="vb-plain" dir="auto">{response}</p>}
      {opening && <p role="status">{t('正在打开预览…', 'Opening preview…')}</p>}
      {unavailable && <div role="alert" className="inline-project-actions">
        {t('预览暂时打不开。', 'Preview unavailable.')}
        <Button onClick={() => setFailed(undefined)}>{t('重新加载', 'Reload')}</Button>
      </div>}
      {using && !visible && !opening && <small>{t('在应用对话里保存后就能使用。', 'Save this app in its chat to start using it.')}</small>}
      {visible && (!turn?.answer || expanded) && <div className="inline-project-view" inert={!!saving}>
        {live ? <Published key={live.number} host={host} id={id} version={live} />
          : checked && <ProjectPreview checked={checked} session={session} onFailure={() => setFailed(draft)} />}
      </div>}
      {preview && visible && current && <small>{t('试用数据独立，保存修改后沿用原有记录。', 'The preview uses separate data. Saving keeps your live records.')}</small>}
      {storageError && <div role="alert" className="inline-project-actions">
        {t('本机保存失败，请检查可用空间或重新打开。', 'Could not save locally. Check available space or reopen the app.')}
        <Button onClick={() => session.flush()}>{t('重试保存', 'Retry save')}</Button>
        <Button onClick={reload}>{t('重新打开', 'Reopen')}</Button>
      </div>}
      {error && <p role="alert">{t('保存失败，请重试。', 'Could not save. Please try again.')}</p>}
      {syncIssue && <p role="status">{syncIssue}</p>}
      {(!waiting || !canSend) && <footer>
        {preview && visible && <Button variant="primary" disabled={saving || !!storageError} data-agent-confirm={save}
          onClick={() => void session.publish()}><Check size={16} />{save}</Button>}
        {preview && current && <Button disabled={saving || !!storageError} data-agent-confirm={t('放弃未保存的修改', 'Discard unpublished changes')}
          onClick={() => { session.edit(current.project, current.lock); void session.flush() }}>{t('放弃修改', 'Discard changes')}</Button>}
        <Button variant="ghost" disabled={saving} onClick={open}>{t('打开应用对话', 'Open app chat')}</Button>
      </footer>}
      {approval.modal}
    </section>
  </>
}
