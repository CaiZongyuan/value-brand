import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { Button, Modal } from '../../ui/controls'
import { defaultAssistant } from '../../../products/client'
import { getLocale, t, useLocale } from '../../ui/i18n'
import { AppConversation, appFailure, type AppTurn } from '../../../apps/web/AppConversation'
import type { ProjectKind } from '../projects/contract'
import { appKind } from '../projects/protocol'
import { checkWidget, readSource } from './development'
import { build, message, publishPreview } from './inline-development'
import { widgetExamples } from './examples'
import { Runtime } from './Runtime'
import { runWidget } from './sandbox'
import { openDevelopment, previewReady, type Turn } from './topics'
import type { ModelSetupProps, Widget, WidgetDeveloper, WidgetHost, WidgetState } from './types'

type Props = {
  host: WidgetHost
  modelSetup?: ComponentType<ModelSetupProps>
  base?: Widget
  prompt?: string
  topicId?: string
  submitted?: boolean
  onDevelopment?: (id?: string) => void
  openProject: (kind: ProjectKind, goal: string, example?: boolean, connection?: WidgetDeveloper) => void
  onClose: () => void
  onPublished: (app: Widget) => void
}

const empty = {}

function reply(turn: Turn): AppTurn {
  const { request, at, status, steps } = turn
  if (turn.answer) return { request, at, answer: turn.answer }
  if (status === 'failed') return { request, at, answer: appFailure(turn.error ?? ''), failed: true }
  if (status === 'stopped') return { request, at, answer: t('已停止。需要时可以继续。', 'Stopped. Continue whenever you like.') }
  if (status === 'working') {
    if (steps.includes('ask')) return { request, at, running: true, answer: t('正在查看应用…', 'Checking the app…') }
    const phase = steps.at(-1)
    const answer = phase === 'repair' ? t('试用时发现了问题，正在修正…', 'Fixing a problem found during testing…')
      : phase === 'check' ? t('正在试用主要功能…', 'Trying the main features…') : t('正在制作应用…', 'Making your app…')
    return { request, at, answer, running: true }
  }
  if (status === 'published') return { request, at, answer: t('已保存到这台设备的「应用」。', 'Saved to Apps on this device.') }
  return { request, at, answer: t('做好了，试试看。想调整哪里，直接告诉我。', 'It’s ready to try. Tell me what you’d like to change.') }
}

export function Studio({ host, base, prompt, topicId, submitted, openProject, onDevelopment, modelSetup: ModelSetup, onClose, onPublished }: Props) {
  useLocale()
  const current = base?.versions.at(-1)
  const [session] = useState(() => openDevelopment(host.scope, base, topicId, prompt))
  const { topic, unsaved } = useSyncExternalStore(session.subscribe, session.read)
  const { html, prompt: request, preview, turns } = topic
  const last = turns.at(-1)
  const running = last?.status === 'working'
  const code = topic.sourceDraft ?? html
  const sent = useRef(!submitted || !host.develop || !prompt)
  const trial = useRef<{ html: string; state: WidgetState }>(undefined)
  const [interacting, setInteracting] = useState(false)
  const [configuring, configure] = useState(false)
  const [connection, setConnection] = useState<WidgetDeveloper>()
  const developer = connection ?? host
  const [history, showHistory] = useState(false)
  const [stage, setStage] = useState<'connect' | 'publish'>()
  const [error, setError] = useState('')
  const controller = useRef<AbortController>(undefined)
  const busy = running || !!stage
  const ready = previewReady(topic) && html !== current?.html
  useEffect(() => {
    onDevelopment?.(session.topic.id)
    if (session.topic.turns.at(-1)?.status !== 'working') session.save({})
    return () => {
      controller.current?.abort()
      session.leave()
      onDevelopment?.()
    }
  }, [session, onDevelopment])
  useEffect(() => {
    if (!submitted || sent.current || !prompt || !host.develop || current || topicId || html) return
    sent.current = true
    void build(session, host.develop, prompt)
  }, [session, submitted, host.develop, current, prompt, topicId, html])

  async function work(action: 'connect' | 'publish') {
    if (busy || controller.current) return
    const task = new AbortController()
    const { signal } = task
    controller.current = task
    setError('')
    setStage(action)
    try {
      if (action === 'connect' && host.recheckModel) {
        const result = await host.recheckModel(signal)
        if (!signal.aborted) setConnection(result)
      } else if (action === 'publish' && preview && ready) {
        const app = await publishPreview(session, signal, trial.current?.html === html ? trial.current.state : undefined)
        if (!signal.aborted) onPublished(app)
      }
    } catch (reason) {
      if (!signal.aborted) setError(message(reason))
    } finally {
      if (controller.current === task) {
        controller.current = undefined
        setStage(undefined)
      }
    }
  }

  function send() {
    const goal = request.trim()
    if (busy || !goal) return
    const kind = appKind(goal)
    if (kind && !code && !current && !turns.length && (host.projectDeveloper || host.server || connection)) {
      session.save({ prompt: '' })
      openProject(kind, goal, false, connection)
      return
    }
    if (!developer.develop) return
    setError('')
    void build(session, developer.develop, goal, developer.model)
  }

  async function check(raw: string, note: string) {
    if (busy) return
    setError('')
    showHistory(false)
    const signal = session.start(note, 'check')
    try {
      const source = readSource(raw, current?.title)
      let features: string[] = []
      const tested = await checkWidget(source, runWidget, signal, names => { features = names })
      signal.throwIfAborted()
      session.finish({ status: 'ready', tested, features }, {
        title: source.title, html: source.html, sourceDraft: undefined, preview: { title: source.title, request: note, tested },
      })
    } catch (reason) {
      if (!signal.aborted) {
        session.finish({ status: 'failed', error: message(reason) })
      }
    }
  }

  if (configuring && ModelSetup) return <ModelSetup server={host.server ?? ''} onCancel={() => configure(false)}
    onConnect={model => { setConnection(model); configure(false) }} />
  const available = html && (preview || html === current?.html)
  const title = preview?.title || current?.title || t('创建应用', 'Create app')
  const canRestore = code && (code !== html || !available)
  return <>
    <AppConversation title={title} assistant={host.assistantName} turns={turns.map(reply)} draft={request}
      openSaved={base ? () => onPublished(base) : undefined}
      change={value => session.save({ prompt: value }, false)} send={send} busy={running} stop={() => session.stop()}
      canSend={!busy && (!!developer.develop || (!code && !!host.projectDeveloper))} back={onClose} history={base ? () => showHistory(true) : undefined}
      save={ready ? () => void work('publish') : undefined} saving={stage === 'publish'} saveDisabled={interacting} updating={!!current}
      confirmation={t('将需求和当前应用发送给 ', 'Send request and app to ') + (developer.modelLabel || host.assistantName || defaultAssistant)}
      suggestions={<>
        <Button variant="plain" onClick={() => openProject('web', '', true)}>{t('习惯打卡', 'Habit tracker')}</Button>
        <Button variant="plain" onClick={() => openProject('react', '', true)}>{t('旅行记账', 'Travel expenses')}</Button>
        {widgetExamples(!!host.calendar).map(source => <Button key={source.title} variant="plain" disabled={busy}
          onClick={() => void check(source.html, t('帮我做一个', 'Make me a ') + source.title)}>{source.title}</Button>)}
      </>}
      notice={<div className="vb-app-notice">
        {!!canRestore && !busy && <Button onClick={() => void check(code, t('打开草稿', 'Open draft'))}>{t('试用草稿', 'Try draft')}</Button>}
        {(!developer.develop || connection) && <>
          {!developer.develop && <p>{t('连接助手后就能按你的想法制作。也可以先试试上面的应用。', 'Connect an assistant to build your idea, or try one of the examples.')}</p>}
          {!developer.develop && host.recheckModel && <Button disabled={busy} onClick={() => void work('connect')}>{t('重新检测', 'Check again')}</Button>}
          {ModelSetup && <Button disabled={busy} onClick={() => { setError(''); configure(true) }}>
            {connection ? t('切换模型', 'Switch model') : t('连接自己的模型', 'Connect your own model')}</Button>}
        </>}
        {unsaved && <p role="alert" className="vb-error">{t('这次修改还没保存，请检查本机空间。', 'Could not save changes. Check device storage.')}</p>}
        {error && <p className="vb-error" role="alert">{error}</p>}
      </div>}
      preview={available && <Runtime id="preview" title={title} html={html} state={topic.trial ?? empty} preview readOnly={false}
        commit={async () => {}} onBusy={setInteracting}
        onTrial={topic.origin && !base ? session.saveTrial : async state => { trial.current = { html, state } }}
        onFailure={() => { setError(t('预览遇到了问题，可以请助手再调整一下。', 'Preview failed. Ask the assistant to adjust the app.')); session.save({ preview: undefined }) }} />}
    />
    {history && base && <Modal title={t('版本记录', 'Version history')} onClose={() => showHistory(false)}>
      <div className="widget-history">{base.versions.slice().reverse().map(entry => <section key={entry.version}>
        <strong>{entry.title} · v{entry.version}</strong><small>{new Date(entry.createdAt).toLocaleString(getLocale())}</small>
        <p>{entry.request}</p>
        {entry.version === current?.version ? <small>{t('当前版本', 'Current version')}</small>
          : <Button onClick={() => void check(entry.html, t('恢复版本 ', 'Restore version ') + entry.version)}>{t('预览并恢复 v', 'Preview and restore v') + entry.version}</Button>}
      </section>)}</div>
    </Modal>}
  </>
}
