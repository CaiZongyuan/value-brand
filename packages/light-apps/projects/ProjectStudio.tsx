import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Button, IconButton, Modal, Textarea } from '../../ui/controls'
import { ArrowUp, Check, Clock3, Eye, FileText, LoaderCircle, MessageCircle, RefreshCcw, Sparkles, Square } from '../../ui/icons'
import { getLocale, t } from '../../ui/i18n'
import { useDirectoryBack } from '../../directory/Confirm'
import type { WidgetDeveloper } from '../widgets/types'
import { useApprovals } from './approvals'
import type { ProjectVersion, ProjectTurn } from './contract'
import { failureText } from './developer'
import { ProjectFiles } from './Files'
import { projectExample } from './examples'
import type { ProjectProps } from './ProjectPage'
import { isolatedCalls } from './runner'
import { isStarter, type ProjectSession } from './session'
import { PluginConsole, Surface } from './Surface'

type Panel = 'chat' | 'preview' | 'files'
type Props = ProjectProps & { session: ProjectSession; published: () => void }

function Steps({ turns }: { turns: ProjectTurn[] }) {
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const last = turns.at(-1)
  useLayoutEffect(() => { following.current = true }, [turns.length])
  useLayoutEffect(() => {
    if (following.current && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [turns.length, last?.steps.length, last?.status])
  return <div className="project-log" role="log" aria-label={t('工程开发对话', 'Project conversation')} ref={log}
    onScroll={event => {
      const target = event.currentTarget
      following.current = target.scrollHeight - target.clientHeight - target.scrollTop < 48
    }}>
    {!last && <div className="project-intro">
      <Sparkles size={25} /><h2>{t('想做什么？', 'What would you like to make?')}</h2>
      <p>{t('描述你想要的界面、操作和要保存的内容。也可以在文件里直接编写。',
        'Describe the interface, actions and data to keep, or start in Files.')}</p>
    </div>}
    {turns.map((turn, index) => <article key={turn.startedAt + '-' + index}>
      <p className="project-question" dir="auto">{turn.request}</p>
      <div className="project-agent"><Sparkles size={16} /><strong>{t('开发助手', 'Developer')}</strong>
        <time>{new Date(turn.startedAt).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })}</time>
      </div>
      <ol>{turn.steps.map((step, i) => <li key={i}>
        {i === turn.steps.length - 1 && turn.status === 'running' ? <LoaderCircle className="project-busy" size={14} /> : <span>·</span>}
        <span dir="auto">{step}</span>
      </li>)}</ol>
      {!!turn.characters && <small>{turn.characters.toLocaleString(getLocale())}{t(' 个输出字符', ' generated characters')}</small>}
      {turn.status === 'failed' && <p className="vb-error" role={turn === last ? 'alert' : undefined}>{turn.error}</p>}
      {turn.status === 'stopped' && <p>{t('已停止，保留了上次的工程。', 'Stopped. The previous project is available.')}</p>}
      {turn.version && <p className="project-confirmed">{t('已发布到本机', 'Published locally')} · v{turn.version}</p>}
    </article>)}
  </div>
}

function VersionList({ versions, restore, close }: {
  versions: ProjectVersion[]; restore: (version: ProjectVersion) => void; close: () => void
}) {
  useDirectoryBack(true, close)
  return <Modal title={t('版本记录', 'Version history')} onClose={close}>
    {versions.slice().reverse().map(version => <section className="project-version" key={version.number}>
      <strong>{version.project.title} · v{version.number}</strong>
      <small>{new Date(version.createdAt).toLocaleString(getLocale())}</small>
      {Object.entries(version.lock).map(([name, pin]) => <code key={name}>{name}@{pin.version}</code>)}
      <Button data-agent-confirm={t('将此版本恢复到草稿并检查', 'Replace the draft with this version and test it')}
        onClick={() => restore(version)}>{t('还原到草稿 v', 'Restore to draft v') + version.number}</Button>
    </section>)}
  </Modal>
}

export function ProjectStudio({ session, host, modelSetup: Setup, home, published }: Props) {
  const snapshot = useSyncExternalStore(session.subscribe, session.read)
  const { record, working, checked, storageError, saving } = snapshot
  const { draft, prompt, turns, versions } = record
  const [panel, choose] = useState<Panel>('chat')
  const [history, showHistory] = useState(false)
  const [setup, configure] = useState(false)
  const [connection, connect] = useState<WidgetDeveloper>()
  const [issue, setIssue] = useState('')
  const [checking, setChecking] = useState(false)
  const [trial, reset] = useState(0)
  const model = connection?.develop ?? host.projectDeveloper
  const label = connection?.modelLabel ?? host.modelLabel ?? host.server
  const busy = working || saving || checking
  const approval = useApprovals()
  const blank = isStarter(draft)
  const current = versions.at(-1)
  const last = turns.at(-1)
  const checkController = useRef<AbortController>(undefined)
  const locale = getLocale()
  const example = useMemo(() => projectExample(draft.kind), [draft.kind, locale])
  const layout = useRef<HTMLDivElement>(null)
  useEffect(() => () => checkController.current?.abort(), [])
  useEffect(() => {
    if (last?.status === 'ready' && checked) choose('preview')
    if (last?.status === 'failed') choose('chat')
  }, [last?.startedAt, last?.status, checked])
  useDirectoryBack(!setup && !history && !approval.modal, () => {
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
    if (panel !== 'chat' && (layout.current?.clientWidth ?? 0) < 760) choose('chat')
    else home()
  })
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
    if (busy || (withModel && (!model || !prompt.trim()))) return
    choose('chat')
    setIssue('')
    void session.run(approval.approve, { model: withModel ? model : undefined, note })
  }
  function loadExample() {
    session.edit(example)
    execute(false, t('试用示例 · ', 'Try example · ') + example.title)
  }
  function restore(version: ProjectVersion) {
    showHistory(false)
    session.edit(version.project, version.lock)
    execute(false, t('恢复版本 v', 'Restore v') + version.number)
  }
  const changed = useMemo(() => JSON.stringify(current?.project) !== JSON.stringify(draft), [current, draft])
  const publishable = checked && last?.status === 'ready' && !issue && !storageError && changed
  const settings = setup && Setup && <Setup server={host.server ?? ''} onCancel={() => configure(false)}
    onConnect={value => { connect(value); configure(false) }} />
  if (settings) return <><Button onClick={() => configure(false)}>{t('返回工程', 'Back to project')}</Button>{settings}</>
  return <div ref={layout} className="project-studio" data-pane={panel}>
    <div className="project-controls">
      <RadioGroup<Panel> aria-label={t('工程视图', 'Project view')} className="project-tabs" value={panel} onValueChange={value => { if (value) choose(value) }}>
        <Radio value="chat"><MessageCircle size={16}/>{t('对话', 'Chat')}</Radio>
        <Radio value="preview"><Eye size={16}/>{t('预览', 'Preview')}</Radio>
        <Radio value="files"><FileText size={16}/>{t('文件', 'Files')}</Radio>
      </RadioGroup>
      <div className="project-actions">
        {current && <IconButton aria-label={t('版本记录', 'Version history')} disabled={busy} onClick={() => showHistory(true)}><Clock3 /></IconButton>}
        {working ? <Button onClick={() => session.stop()}><Square size={16} />{t('停止', 'Stop')}</Button>
          : <Button disabled={busy || blank} onClick={() => execute(false)}>{t('运行检查', 'Run checks')}</Button>}
        {publishable && <Button variant="primary" disabled={busy} data-agent-confirm={t('发布本机工程并保留应用数据', 'Publish project locally and keep app data')}
          onClick={async () => { if (await session.publish()) published() }}><Check size={16} />
          {current ? t('发布新版本', 'Publish update') : t('发布到本机', 'Publish locally')}
        </Button>}
      </div>
    </div>
    {(issue || storageError || snapshot.error) && <p className="vb-error" role="alert">{issue || storageError || snapshot.error}</p>}
    <div className="project-panes">
      <div className="project-dialogue">
        <Steps turns={turns} />
        <div className="project-dock">
          {blank && !working && <Button variant="ghost" className="project-example" onClick={loadExample}>
            {t('试用示例 · ', 'Try example · ') + example.title}
          </Button>}
          <form className="project-prompt" onSubmit={event => { event.preventDefault(); execute(true) }}>
            <Textarea aria-label={t('工程需求', 'Project request')} value={prompt} disabled={busy} maxLength={4000} rows={3}
              placeholder={blank ? t('描述你要的功能…', 'Describe what you need…') : t('告诉助手下一步怎么改…', 'Describe the next change…')}
              onValueChange={value => session.write(value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey && model &&
                  (event.ctrlKey || event.metaKey || window.matchMedia('(pointer: fine)').matches)) {
                  event.preventDefault()
                  execute(true)
                }
              }} />
            <div className="project-actions">
              {!model && host.recheckModel && <Button type="button" disabled={busy} onClick={() => void recheck()}>{t('重新检测', 'Check again')}</Button>}
              {Setup && (!model || connection) && <Button type="button" disabled={busy} onClick={() => { setIssue(''); configure(true) }}>
                {connection ? t('切换模型', 'Change model') : t('连接自己的模型', 'Connect your own model')}</Button>}
              {model && <Button type="submit" variant="primary" disabled={busy || !prompt.trim()}
                data-agent-confirm={t('将当前需求、近期开发需求和工程文件发送到 ', 'Send request, recent goals and project files to ') + label}>
                {blank ? t('生成工程', 'Generate project') : t('修改工程', 'Revise project')}<ArrowUp size={16} /></Button>}
            </div>
          </form>
          <small>{model ? <>{t('需求、近期目标和源码 → ', 'Request, recent goals and source → ')}<bdi>{label}</bdi>
            {t('。检查失败时可发送测试诊断并重试一次，另计用量。', '. One repair with test diagnostics may incur extra usage.')}</>
            : t('可以离线编辑和运行，连接支持工程开发的模型后可用对话修改。', 'Edit and run locally, or connect a model to make changes by chat.')}</small>
        </div>
      </div>
      <div className="project-workbench">
        {panel === 'files' ? <ProjectFiles project={draft} disabled={!!busy} onChange={value => { setIssue(''); session.edit(value) }} />
          : working ? <div className="project-placeholder"><LoaderCircle className="project-busy" /><p>{last?.steps.at(-1)}</p></div>
          : checked ? <>
            <div className="project-preview-tools">
              <small>{t('独立试用数据', 'Isolated test data')}</small>
              <Button variant="ghost" onClick={() => { reset(n => n + 1); setIssue('') }}><RefreshCcw size={16} />{t('重置试用', 'Reset preview')}</Button>
            </div>
            {draft.kind === 'plugin' ? <PluginConsole key={trial} project={draft} />
              : <Surface key={trial} html={checked.build.html} preview requests={signal => isolatedCalls(draft, signal)} onFailure={setIssue} />}
          </> : <div className="project-placeholder">
            <Eye size={28} />
            <h2>{blank ? t('交互预览', 'Live preview') : draft.title}</h2>
            <p>{blank ? t('生成工程或试用示例后，在这里操作应用。', 'Generate a project or try an example to interact with it here.')
              : t('运行检查后可试用当前草稿。', 'Run checks to try the current draft.')}</p>
            <Button onClick={() => blank ? loadExample() : execute(false)}>{blank ? t('试用示例 · ', 'Try example · ') + example.title : t('检查并预览', 'Test and preview')}</Button>
          </div>}
      </div>
    </div>
    {history && <VersionList versions={versions} close={() => showHistory(false)} restore={restore} />}
    {approval.modal}
  </div>
}
