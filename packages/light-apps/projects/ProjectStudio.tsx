import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal } from '../../ui/controls'
import { getLocale, t } from '../../ui/i18n'
import { useDirectoryBack } from '../../directory/Confirm'
import { AppConversation, appFailure, type AppTurn } from '../../../apps/web/AppConversation'
import { appSummary } from '../app-chat'
import type { WidgetDeveloper } from '../widgets/types'
import { useApprovals } from './approvals'
import type { ProjectData, ProjectVersion, ProjectTurn } from './contract'
import { failureText } from './developer'
import { projectExample } from './examples'
import type { ProjectProps } from './ProjectPage'
import type { CheckedProject } from './review'
import { isolatedCalls } from './runtime'
import { isStarter, type ProjectSession } from './session'
import { PluginConsole, Surface } from './Surface'

type Props = ProjectProps & { session: ProjectSession; published: () => void }

export function projectReply(turn: ProjectTurn): AppTurn {
  const { request, startedAt: at } = turn
  if (turn.answer) return { request, at, answer: turn.answer }
  if (turn.status === 'failed') return { request, at, answer: appFailure(turn.error || ''), failed: true }
  if (turn.status === 'stopped') return { request, at, answer: t('已停止。需要时可以继续。', 'Stopped. Continue whenever you like.') }
  if (turn.status === 'running') {
    const last = turn.steps.at(-1) ?? ''
    if (last === 'ask') return { request, at, answer: t('正在查看应用…', 'Checking the app…'), running: true }
    const answer = /修复|Repair/i.test(last) ? t('试用时发现了问题，正在修正…', 'Fixing a problem found during testing…')
      : turn.steps.length > 2 ? t('正在试用主要功能…', 'Trying the main features…') : t('正在制作应用…', 'Making your app…')
    return { request, at, answer, running: true }
  }
  const saved = turn.version && t('已保存到这台设备的「应用」。', 'Saved to Apps on this device.')
  const answer = [appSummary(turn.summary), saved].filter(Boolean).join('\n')
  return { request, at, answer: answer || t('做好了，试试看。想调整哪里，直接告诉我。', 'It’s ready to try. Tell me what you’d like to change.') }
}

export function ProjectPreview({ checked, session, onFailure }: {
  checked: CheckedProject; session: ProjectSession; onFailure: (message: string) => void
}) {
  const { project, build } = checked
  const [initial, setInitial] = useState<{ checked: CheckedProject; data?: ProjectData }>()
  const failure = useRef(onFailure)
  failure.current = onFailure
  useEffect(() => {
    let active = true
    session.restoreTrial().then(data => {
      if (active) setInitial({ checked, data })
    }, () => {
      if (active) failure.current(t('试用记录暂时打不开，请重新加载。', 'Reopen to restore your trial entries.'))
    })
    return () => { active = false; void session.flush() }
  }, [checked, session])
  if (initial?.checked !== checked) return <p role="status">{t('正在打开预览…', 'Opening preview…')}</p>
  function persist(data: ProjectData) {
    if (session.read().checked === checked) session.saveTrial(data)
  }
  if (project.kind === 'plugin') return <PluginConsole project={project} trial={initial.data} onTrial={persist} />
  return <Surface html={build.html} preview requests={signal => isolatedCalls(project, signal, persist, initial.data)} onFailure={onFailure} />
}

function VersionList({ versions, restore, close }: {
  versions: ProjectVersion[]; restore: (version: ProjectVersion) => void; close: () => void
}) {
  useDirectoryBack(true, close)
  return <Modal title={t('版本记录', 'Version history')} onClose={close}>
    {versions.slice().reverse().map(version => <section className="project-version" key={version.number}>
      <strong>{version.project.title} · v{version.number}</strong>
      <small>{new Date(version.createdAt).toLocaleString(getLocale())}</small>
      <Button data-agent-confirm={t('将此版本恢复到草稿并检查', 'Replace the draft with this version and test it')}
        onClick={() => restore(version)}>{t('还原到草稿 v', 'Restore to draft v') + version.number}</Button>
    </section>)}
  </Modal>
}

export function ProjectStudio({ session, host, modelSetup: Setup, home, published, submitted, example, manage }: Props) {
  const snapshot = useSyncExternalStore(session.subscribe, session.read)
  const { record, working, checked, storageError, saving } = snapshot
  const { draft, prompt, turns, versions } = record
  const [history, showHistory] = useState(false)
  const [setup, configure] = useState(false)
  const [connection, connect] = useState<WidgetDeveloper>()
  const [issue, setIssue] = useState('')
  const [checking, setChecking] = useState(false)
  const model = connection?.develop ?? host.projectDeveloper
  const label = connection?.modelLabel ?? host.modelLabel ?? host.server
  const busy = !!(working || saving || checking)
  const approval = useApprovals()
  const blank = isStarter(draft)
  const current = versions.at(-1)
  const last = turns.at(-1)
  const [reopening, setReopening] = useState(!checked && !blank && last?.status === 'ready')
  const checkController = useRef<AbortController>(undefined)
  const started = useRef(!example && (!submitted || !model || !prompt.trim()))
  useEffect(() => () => checkController.current?.abort(), [])
  useEffect(() => {
    if (!reopening) return
    const task = new AbortController()
    session.reopenPreview(approval.approve, task.signal).catch(() => {
      if (!task.signal.aborted) setIssue(t('预览暂时打不开，请重新试用。', 'Preview unavailable. Please retry.'))
    }).finally(() => { if (!task.signal.aborted) setReopening(false) })
    return () => task.abort()
  }, [session, reopening])
  useEffect(() => {
    if (started.current || working || turns.length) return
    if (example) {
      started.current = true
      const sample = projectExample(draft.kind)
      session.edit(sample)
      void session.run(approval.approve, { note: t('帮我做一个', 'Make me a ') + sample.title })
    } else if (submitted && model && prompt.trim() && blank) {
      started.current = true
      void session.run(approval.approve, { model })
    }
  }, [session, submitted, model, example, turns.length, working, draft.kind, blank, prompt, approval.approve])
  async function recheck() {
    if (!host.recheckModel || checking) return
    const task = new AbortController()
    checkController.current = task
    setChecking(true)
    setIssue('')
    try { connect(await host.recheckModel(task.signal, true)) }
    catch (error) { if (!task.signal.aborted) setIssue(failureText(error)) }
    finally { setChecking(false) }
  }
  function execute(withModel: boolean, note?: string) {
    if (busy) return
    if (withModel && (!model || !prompt.trim())) return
    setIssue('')
    setReopening(false)
    void session.run(approval.approve, { model: withModel ? model : undefined, ask: (connection ?? host).model, note })
  }
  function restore(version: ProjectVersion) {
    showHistory(false)
    session.edit(version.project, version.lock)
    execute(false, t('恢复版本 v', 'Restore v') + version.number)
  }
  const changed = useMemo(() => JSON.stringify(current?.project) !== JSON.stringify(draft), [current, draft])
  const publishable = checked && last?.status === 'ready' && !issue && !storageError && changed
  if (setup && Setup) return <Setup server={host.server ?? ''} onCancel={() => configure(false)}
    onConnect={value => { connect(value); configure(false) }} />
  return <>
    <AppConversation title={blank ? t('创建应用', 'Create app') : draft.title} assistant={host.assistantName}
      openSaved={current ? published : undefined}
      turns={turns.map(projectReply)} draft={prompt} change={text => session.write(text)} send={() => execute(true)}
      busy={working} stop={() => session.stop()} canSend={!busy && !!model}
      back={home} history={current ? () => showHistory(true) : undefined} updating={!!current} saving={saving}
      save={publishable ? async () => { if (await session.publish()) published() } : undefined}
      confirmation={t('将需求和当前应用发给 ', 'Send request and app to ') + label}
      extra={manage}
      notice={<div className="vb-app-notice">
        {!model && <p>{t('连接助手后就能根据你的需求制作。', 'Connect your assistant to continue.')}</p>}
        {!model && host.recheckModel && <Button disabled={busy} onClick={() => void recheck()}>{t('重新检测', 'Check again')}</Button>}
        {Setup && (!model || connection) && <Button disabled={busy} onClick={() => { setIssue(''); configure(true) }}>
          {connection ? t('切换模型', 'Change model') : t('连接自己的模型', 'Connect your own model')}</Button>}
        {(issue || storageError || snapshot.error) && <p className="vb-error" role="alert">{storageError || snapshot.error || t('预览暂时打不开，请重新试用。', 'Preview unavailable. Please retry.')}</p>}
        {reopening && <p role="status">{t('正在打开预览…', 'Opening preview…')}</p>}
        {!blank && !checked && !working && !reopening && <Button disabled={busy} onClick={() => execute(false, t('看看现在的效果', 'Show the current app'))}>{t('打开预览', 'Open preview')}</Button>}
      </div>}
      preview={checked && <ProjectPreview checked={checked} session={session} onFailure={setIssue} />} />
    {history && <VersionList versions={versions} close={() => showHistory(false)} restore={restore} />}
    {approval.modal}
  </>
}
