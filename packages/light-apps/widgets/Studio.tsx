import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { Button, Textarea } from '../../ui/controls'
import { ArrowLeft, ArrowUp, Check, Clock3, Eye, FileText, HandHeart, ListChecks, MessageCircle, Notebook, RefreshCcw, Sparkles, Square } from '../../ui/icons'
import { getLocale, t, useLocale } from '../../ui/i18n'
import { useDirectoryBack } from '../../directory/Confirm'
import { checkWidget, developWidget, initialize, readSource } from './development'
import { widgetExamples } from './examples'
import { parseMarkup } from './markup'
import { Runtime } from './Runtime'
import { runWidget } from './sandbox'
import { publishWidget, WidgetConflict } from './store'
import { Conversation } from './Conversation'
import { openDevelopment, type DevelopmentSession } from './topics'
import { widgetLimits, type ModelSetupProps, type Widget, type WidgetDeveloper, type WidgetHost, type WidgetSource } from './types'
import './studio.css'

type Props = {
  host: WidgetHost
  modelSetup?: ComponentType<ModelSetupProps>
  base?: Widget
  prompt?: string
  topicId?: string
  onDevelopment?: (id?: string) => void
  onClose: () => void
  onPublished: (app: Widget) => void
}

const empty = {}
const exampleIcons = [ListChecks, HandHeart, Notebook, Sparkles]

function message(reason: unknown) {
  if (reason instanceof WidgetConflict) return t('应用已更新，请返回应用重新打开，核对修改。', 'The app changed. Reopen it to review your edits.')
  return reason instanceof Error ? reason.message.slice(0, 500) : t('操作未完成，请重试。', 'Please try again.')
}

function exampleDetails() {
  return [t('计算每人应付金额', 'Split a group expense'), t('跟踪阅读和运动进度', 'Track reading and exercise'),
    t('随时记下灵感', 'Capture ideas as they come'), t('试用时间、网页与助手', 'Try the clock, web and assistant')]
}

function Examples({ mobile, choose }: { mobile: boolean; choose: (source: WidgetSource) => void }) {
  const details = exampleDetails()
  return <section className="dev-examples">
    <h2>{t('从本机示例开始', 'Start with an offline example')}</h2>
    <div>{widgetExamples(mobile).map((source, index) => {
      const Icon = exampleIcons[index]
      return <Button key={source.title} className="dev-example" variant="plain" aria-label={source.title} onClick={() => choose(source)}>
        <Icon size={22} /><strong>{source.title}</strong><span>{details[index]}</span>
      </Button>
    })}</div>
  </section>
}

async function build(session: DevelopmentSession, model: WidgetDeveloper['develop'], goal: string, history: string[]) {
  const html = session.topic.sourceDraft ?? session.topic.html
  const signal = session.start(goal, 'generate')
  try {
    let stage: 'generate' | 'repair' = 'generate'
    const generate: WidgetDeveloper['develop'] = (prompt, signal, progress) => model(prompt, signal, progress, session.topic.id)
    const result = await developWidget(generate, goal, html, runWidget, signal, phase => {
      if (signal.aborted) return
      if (phase !== 'check') stage = phase
      session.progress(phase)
    }, {
      history,
      onRetry: reason => { if (!signal.aborted) session.progress('repair', undefined, reason) },
      onProgress: characters => { if (!signal.aborted) session.progress(stage, characters) },
    })
    signal.throwIfAborted()
    const { source, tested, edits, features } = result
    if (source.html === html) throw new Error(t('这次没有产生修改，请指出想改的功能。', 'No changes were made. Name a feature to change.'))
    session.finish({ status: 'ready', tested, edits, features }, {
      html: source.html, title: source.title, sourceDraft: undefined, preview: { title: source.title, request: goal, tested },
    })
  } catch (reason) {
    if (!signal.aborted) session.finish({ status: 'failed', error: message(reason) }, { prompt: goal })
  }
}

export function Studio({ host, base, prompt, topicId, onDevelopment, modelSetup: ModelSetup, onClose, onPublished }: Props) {
  useLocale()
  const current = base?.versions.at(-1)
  const [session] = useState(() => openDevelopment(host.scope, base, topicId, prompt))
  const { topic, unsaved } = useSyncExternalStore(session.subscribe, session.read)
  const { html, prompt: request, preview, turns } = topic
  const last = turns.at(-1)
  const running = last?.status === 'working'
  const code = topic.sourceDraft ?? html
  const [editing, setEditing] = useState(() => topic.sourceDraft !== undefined ||
    (!!html && !preview && (html !== current?.html || (!host.develop && !ModelSetup))))
  const [configuring, configure] = useState(false)
  const [connection, setConnection] = useState<WidgetDeveloper>()
  const developer = connection ?? host
  const [history, showHistory] = useState(false)
  const [showApp, showPreview] = useState(editing)
  const [trial, restartTrial] = useState(0)
  const [stage, setStage] = useState<'connect' | 'publish'>()
  const [error, setError] = useState('')
  const controller = useRef<AbortController>(undefined)
  const input = useRef<HTMLTextAreaElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const busy = running || !!stage
  const ready = !!preview && html !== current?.html && code === html && last?.status === 'ready'
  const previous = turns.filter(turn => turn.steps.includes('generate') && (turn.status === 'ready' || turn.status === 'published'))
    .slice(-3).map(turn => turn.request)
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
    if (last?.status === 'ready' && topic.sourceDraft === undefined) {
      setEditing(false)
      showPreview(true)
    }
  }, [last?.status, last?.at])

  function back() {
    if (stage === 'publish') return
    if (configuring) return configure(false)
    if (history) return showHistory(false)
    if (editing) {
      setEditing(false)
      showPreview(false)
      return
    }
    if (showApp && window.matchMedia('(max-width: 800px)').matches) return showPreview(false)
    onClose()
  }
  useDirectoryBack(true, back)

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
        const state = base?.state ?? {}
        const probe = await runWidget(html, state, initialize, signal)
        parseMarkup(probe.html)
        signal.throwIfAborted()
        const app = await publishWidget(host.scope, base, { title: preview.title, html }, preview.request, state, topic.id)
        session.publishedAs(app)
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

  function generate() {
    const goal = request.trim()
    if (busy || !developer.develop || !goal) return
    setError('')
    setEditing(false)
    showPreview(false)
    void build(session, developer.develop, goal, previous)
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
        showPreview(false)
      }
    }
  }

  const retry = () => {
    if (last) session.save({ prompt: last.request })
    showPreview(false)
    input.current?.focus()
  }
  const previewAvailable = !!html && (!!preview || html === current?.html)
  const showSource = () => { setEditing(!editing); showPreview(!editing) }
  const mobileToggle = () => showPreview(!showApp)
  const heading = preview?.title ?? current?.title ?? t('制作轻应用', 'Build an app')
  const examples = !html && !running && <Examples mobile={!!host.calendar}
    choose={source => void check(source.html, t('从示例创建「' + source.title + '」', 'Start with “' + source.title + '”'))} />
  return <section className="dev-topic" data-app={showApp || undefined} data-empty={!html || undefined}>
    <header className="dev-bar">
      <Button variant="ghost" aria-label={t('返回', 'Back')} onClick={back} disabled={stage === 'publish'}>
        <ArrowLeft /><span>{t('返回', 'Back')}</span>
      </Button>
      <h1 title={heading}>{heading}</h1>
      {base && !configuring && <Button variant="ghost" disabled={busy} onClick={() => showHistory(value => !value)} aria-expanded={history}
        aria-label={history ? t('返回编辑', 'Back to editing') : t('版本记录', 'Version history')}>
        <Clock3 /><span>{history ? t('返回编辑', 'Back to editing') : t('版本记录', 'Version history')}</span>
      </Button>}
      {!history && !configuring && <>
        <Button variant="ghost" className="dev-switch" onClick={mobileToggle} disabled={!previewAvailable && !editing && !showApp}>
          {showApp ? <MessageCircle /> : <Eye />}{showApp ? t('对话', 'Chat') : editing ? t('源码', 'Source') : t('预览', 'Preview')}
        </Button>
        {ready && <Button variant="primary" disabled={busy} onClick={() => void work('publish')}
          data-agent-confirm={t('发布到本机并保留现有数据', 'Publish locally and keep existing data')}>
          <Check />{stage === 'publish' ? t('正在保存…', 'Saving…') : base ? t('发布新版本', 'Publish update') : t('保存到应用', 'Save to apps')}
        </Button>}
      </>}
    </header>
    {unsaved && <p role="alert" className="vb-error">{t('本机空间不足或其他窗口已修改话题，当前修改未保存。', 'Storage is full or the topic changed elsewhere. Changes are unsaved.')}</p>}
    {error && <p role="alert" className="vb-error">{error}</p>}
    {configuring && ModelSetup ? <ModelSetup server={host.server ?? ''} onCancel={() => configure(false)}
      onConnect={model => { setConnection(model); configure(false) }} />
    : history && base ? <div className="widget-page widget-history">
      {base.versions.slice().reverse().map(entry => <section key={entry.version}>
        <strong>{entry.title} · v{entry.version}</strong>
        <small>{new Date(entry.createdAt).toLocaleString(getLocale())}</small>
        <p>{entry.request}</p>
        {entry.version === current?.version ? <small>{t('当前版本', 'Current version')}</small>
          : <Button onClick={() => void check(entry.html, t('恢复版本 ', 'Restore version ') + entry.version)}>{t('预览并恢复 v', 'Preview and restore v') + entry.version}</Button>}
      </section>)}
    </div> : <div className="dev-body">
      <div className="dev-dialogue">
        <Conversation turns={turns} busy={busy} retry={retry} openPreview={() => {
          setEditing(false)
          showPreview(true)
          if (canvas.current) {
            canvas.current.scrollTop = 0
            canvas.current.focus()
          }
        }} />
        <div className="dev-compose">
          {!developer.develop && <div className="dev-provider">
            {host.api ? <small><bdi>{host.server}</bdi>{t(' 尚未开放应用生成。请连接自己的模型，或在服务器升级后重新检测。',
              ' does not offer app generation yet. Connect your own model or check again after an upgrade.')}</small>
              : <small>{t('连接模型后可以按需求生成，也可以直接试用本机示例。', 'Connect a model to build an app or try an offline example.')}</small>}
            {host.recheckModel && <Button disabled={busy} onClick={() => void work('connect')}><RefreshCcw />
              {stage === 'connect' ? t('检测中…', 'Checking…') : t('重新检测', 'Check again')}</Button>}
            {ModelSetup && <Button variant="primary" disabled={busy} onClick={() => { setError(''); configure(true) }}>
              {t('连接自己的模型', 'Connect your own model')}</Button>}
          </div>}
          <form className="dev-input" onSubmit={event => { event.preventDefault(); generate() }}>
            {(developer.develop || ModelSetup || host.recheckModel) && <Textarea ref={input}
              aria-label={html ? t('告诉助手你想怎么改', 'What would you like to change?') : t('你想做什么？', 'What should the app do?')}
              value={request} onValueChange={value => session.save({ prompt: value }, false)} rows={3}
              maxLength={widgetLimits.request} disabled={busy}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && developer.develop &&
                  (event.ctrlKey || event.metaKey || window.matchMedia('(pointer: fine)').matches)) {
                  event.preventDefault()
                  generate()
                }
              }}
              placeholder={html ? t('继续说说你想改哪里…', 'Describe your next change…')
                : t('例如，做一个按类别统计的旅行预算本…', 'Build a travel budget by category…')} />}
            <div className="dev-input-actions">
              <Button variant="ghost" type="button" disabled={busy} aria-expanded={editing} onClick={showSource}>
                <FileText size={16} />{editing ? t('收起源码', 'Hide source') : html ? t('编辑源码', 'Edit source') : t('粘贴 HTML', 'Paste HTML')}
              </Button>
              {connection && ModelSetup && !host.develop && <Button variant="ghost" type="button" disabled={busy}
                onClick={() => configure(true)}>{t('切换模型', 'Switch model')}</Button>}
              {running ? <Button type="button" onClick={() => session.stop()}><Square size={15} />{t('停止', 'Stop')}</Button>
                : developer.develop && <Button type="submit" variant="primary" disabled={busy || !request.trim()}
                  data-agent-confirm={t('将需求和当前源码发给 ', 'Send the request and current source to ') + developer.modelLabel}>
                  {html ? t('生成修改版', 'Revise app') : t('生成轻应用', 'Generate app')}<ArrowUp size={17} />
                </Button>}
            </div>
          </form>
          {developer.develop && <small className="dev-consent">
            {t('需求', 'Request')}{code && t('、源码', ', source')}{!!previous.length && t('和最近 ' + previous.length + ' 条需求', ' and ' + previous.length + ' recent requests')}
            {' → '}<bdi>{developer.modelLabel}</bdi>{t('。失败时可自动重试一次并计费。', '. One automatic retry may use extra credits.')}
          </small>}
        </div>
      </div>
      <div className="dev-canvas" ref={canvas} tabIndex={-1}>
        {editing ? <div className="widget-code">
          <Textarea aria-label={t('轻应用 HTML 源码', 'App HTML source')} value={code} dir="ltr" spellCheck={false}
            autoCapitalize="off" rows={10} disabled={busy} maxLength={widgetLimits.html}
            onValueChange={value => session.save({ sourceDraft: value }, false)} />
          <Button disabled={busy || !code.trim()} onClick={() => void check(code, request.trim() || t('手动编辑', 'Edited manually'))}>
            <RefreshCcw />{t('测试并预览', 'Test and preview')}
          </Button>
        </div> : previewAvailable ? <div className="dev-preview">
          <header><strong>{t('交互预览', 'Live preview')}</strong>
            <Button variant="ghost" onClick={() => restartTrial(n => n + 1)}><RefreshCcw size={16} />{t('重置试用', 'Reset preview')}</Button>
          </header>
          <Runtime key={trial} id="preview" title={preview?.title || current?.title || ''} html={html}
            state={empty} preview readOnly={false} commit={async () => {}}
            onFailure={issue => { setError(issue); session.save({ preview: undefined }) }} />
          <small>{t('试用数据只在本次预览中生效。', 'Preview data lasts for this trial only.')}</small>
        </div> : examples || <div className="dev-wait"><Sparkles /><p>{running
          ? t('检查通过后在这里试用', 'Preview will appear once checks pass')
          : t('可以修改源码或继续对话', 'Edit the source or continue the conversation')}</p></div>}
      </div>
    </div>}
  </section>
}
