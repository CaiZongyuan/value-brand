import { useEffect, useRef, useState, type ComponentType } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Button, Textarea } from '../../ui/controls'
import { ArrowLeft, Check, RefreshCcw, Sparkles, Square } from '../../ui/icons'
import { getLocale, t, useLocale } from '../../ui/i18n'
import { useDirectoryBack } from '../../directory/Confirm'
import { checkWidget, developWidget, initialize, readSource } from './development'
import { widgetExamples } from './examples'
import { parseMarkup } from './markup'
import { Runtime } from './Runtime'
import { runWidget } from './sandbox'
import { publishWidget, WidgetConflict } from './store'
import { widgetLimits, type ModelSetupProps, type Widget, type WidgetDeveloper, type WidgetHost, type WidgetSource, type WidgetVersion } from './types'

type Props = {
  host: WidgetHost
  modelSetup?: ComponentType<ModelSetupProps>
  base?: Widget
  prompt?: string
  onClose: () => void
  onPublished: (app: Widget) => void
}

type Checked = { source: WidgetSource; tested: number; repaired?: boolean; request: string }
type Stage = 'connect' | 'generate' | 'check' | 'repair' | 'publish'
const empty = {}

function draftFor(key: string, version: number) {
  try {
    const draft = JSON.parse(localStorage.getItem(key) || 'null')
    if (draft?.version === version && typeof draft.html === 'string' && typeof draft.prompt === 'string') return draft as {
      html: string; prompt: string
    }
  } catch { /* Storage can be unavailable. */ }
}

export function Studio({ host, base, prompt, modelSetup: ModelSetup, onClose, onPublished }: Props) {
  useLocale()
  const current = base?.versions.at(-1)
  const version = current?.version ?? 0
  const key = 'fioly.widget-draft:' + JSON.stringify([host.scope, base?.id ?? null])
  const [draft] = useState(() => prompt ? undefined : draftFor(key, version))
  const [request, setRequest] = useState(prompt || draft?.prompt || '')
  const [html, setHtml] = useState(draft?.html ?? current?.html ?? '')
  const [editing, setEditing] = useState(!!draft?.html || (!host.develop && !ModelSetup && !!current))
  const [configuring, configure] = useState(false)
  const [connection, setConnection] = useState<WidgetDeveloper>()
  const developer = connection ?? host
  const [checked, setChecked] = useState<Checked>()
  const [history, showHistory] = useState(false)
  const [stage, setStage] = useState<Stage>()
  const [error, setError] = useState('')
  const [unsaved, setUnsaved] = useState(false)
  const controller = useRef<AbortController>(undefined)
  const preview = useRef<HTMLDivElement>(null)
  const busy = !!stage
  const status = {
    connect: t('正在检测服务器…', 'Checking server…'),
    generate: t('正在编写应用…', 'Writing the app…'),
    check: t('正在测试交互和重新打开…', 'Testing controls and reload…'),
    repair: t('正在根据测试结果修复…', 'Repairing a failed check…'),
    publish: t('正在保存到本机…', 'Saving on this device…'),
  }
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    if (checked) preview.current?.scrollIntoView({ block: 'start' })
  }, [checked])
  useEffect(() => {
    try {
      if (request || html !== (current?.html ?? '')) localStorage.setItem(key, JSON.stringify({ version, html, prompt: request }))
      else localStorage.removeItem(key)
      setUnsaved(false)
    } catch { setUnsaved(true) }
  }, [key, version, request, html, current])

  function stop() {
    controller.current?.abort()
    controller.current = undefined
    setStage(undefined)
  }
  function back() {
    if (stage === 'publish') return
    if (configuring) return configure(false)
    if (history) return showHistory(false)
    stop()
    onClose()
  }
  useDirectoryBack(true, back)

  async function work(action: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return
    const task = new AbortController()
    controller.current = task
    setError('')
    try { await action(task.signal) }
    catch (reason) {
      if (task.signal.aborted) return
      if (reason instanceof WidgetConflict) setError(t('应用已更新。请返回应用重新打开，核对修改。', 'The app changed. Reopen it to review your edits.'))
      else setError(reason instanceof Error ? reason.message.slice(0, 500) : t('操作未完成，请重试。', 'Please try again.'))
    } finally {
      if (controller.current === task) {
        controller.current = undefined
        setStage(undefined)
      }
    }
  }

  function reconnect() {
    const recheck = host.recheckModel
    if (!recheck) return
    void work(async signal => {
      setStage('connect')
      const result = await recheck(signal)
      signal.throwIfAborted()
      setConnection(result)
    })
  }

  function generate() {
    const model = developer.develop
    if (!model || !request.trim()) return
    const goal = request.trim()
    void work(async signal => {
      setChecked(undefined)
      const result = await developWidget(model, goal, html, runWidget, signal, (phase, proposed) => {
        setStage(phase)
        if (proposed !== undefined) setHtml(proposed)
      })
      signal.throwIfAborted()
      setHtml(result.source.html)
      setChecked({ ...result, request: goal })
      setEditing(false)
      setRequest('')
    })
  }

  function check(raw: string, note: string) {
    void work(async signal => {
      setStage('check')
      setChecked(undefined)
      setHtml(raw)
      showHistory(false)
      const source = readSource(raw, current?.title)
      const tested = await checkWidget(source, runWidget, signal)
      signal.throwIfAborted()
      setHtml(source.html)
      setChecked({ source, tested, request: note })
      setEditing(false)
    })
  }

  function publish() {
    if (!checked) return
    void work(async signal => {
      setStage('publish')
      const state = base?.state ?? {}
      const probe = await runWidget(checked.source.html, state, initialize, signal)
      parseMarkup(probe.html)
      signal.throwIfAborted()
      const app = await publishWidget(host.scope, base, checked.source, checked.request, state)
      if (signal.aborted) return
      try { localStorage.removeItem(key) } catch { /* The published version already exists. */ }
      onPublished(app)
    })
  }

  const chooseVersion = (entry: WidgetVersion) => check(entry.html, t('恢复版本 ', 'Restore version ') + entry.version)
  const sourceChanged = html !== current?.html
  return <section className="widget-page widget-studio">
    <header className="widget-actions">
      <Button variant="ghost" onClick={back} disabled={stage === 'publish'}><ArrowLeft />{t('返回', 'Back')}</Button>
      {base && !configuring && <Button disabled={busy} onClick={() => showHistory(value => !value)} aria-expanded={history}>
        {history ? t('返回编辑', 'Back to editing') : t('版本记录', 'Version history')}
      </Button>}
    </header>
    <h1>{current ? current.title : t('制作轻应用', 'Build an app')}</h1>
    {configuring && ModelSetup ? <ModelSetup server={host.server ?? ''} onCancel={() => configure(false)}
      onConnect={model => { setConnection(model); configure(false) }} />
    : history && base ? <div className="widget-history">
      {base.versions.slice().reverse().map(entry => <section key={entry.version}>
        <strong>{entry.title} · v{entry.version}</strong>
        <small>{new Date(entry.createdAt).toLocaleString(getLocale())}</small>
        <p>{entry.request}</p>
        {entry.version === version ? <small>{t('当前版本', 'Current version')}</small>
          : <Button onClick={() => chooseVersion(entry)}>{t('预览并恢复 v', 'Preview and restore v') + entry.version}</Button>}
      </section>)}
    </div> : <>
      {developer.develop || ModelSetup || host.recheckModel ? <form className="widget-build" onSubmit={e => { e.preventDefault(); generate() }}>
        <Field>
          <FieldLabel>{html ? t('告诉助手你想怎么改', 'What would you like to change?') : t('你想做什么？', 'What should the app do?')}</FieldLabel>
          <Textarea value={request} onValueChange={setRequest} rows={3} maxLength={widgetLimits.request} disabled={busy}
            placeholder={html ? t('例如，增加一个重置按钮', 'For example, add a reset button')
              : t('做一个旅行分账计算器，可以输入总金额和人数', 'Build a travel calculator that splits expenses by headcount')} />
        </Field>
        {developer.develop ? <small>{t('将需求', 'Send your request')}{html && t('及当前源码', ' and current source')}
          {t('发给 ', ' to ')}<bdi>{developer.modelLabel}</bdi>{t('。测试失败时自动修复一次，可能额外消耗额度。', '. One automatic repair may use additional credits.')}</small>
          : host.api ? <small><bdi>{host.server}</bdi>{t(' 暂不支持生成轻应用。可以连接自己的模型，或请管理员升级服务器后重新检测。',
            ' does not offer app generation yet. Connect your own model or check again after the administrator updates the server.')}</small>
          : <small>{t('连接模型后可以按需求生成。也可以直接试用下方示例。', 'Connect a model to generate an app or try an example below.')}</small>}
        <div className="widget-actions">
          {!developer.develop && host.recheckModel && <Button type="button" disabled={busy} onClick={reconnect}>
            <RefreshCcw />{t('重新检测', 'Check again')}
          </Button>}
          {ModelSetup && !host.develop && <Button type="button" variant={connection ? 'ghost' : 'primary'} disabled={busy}
            onClick={() => { setError(''); configure(true) }}>
            {connection ? t('切换模型', 'Switch model') : t('连接自己的模型', 'Connect your own model')}
          </Button>}
          {developer.develop && <Button variant="primary" type="submit" disabled={busy || !request.trim()}
            data-agent-confirm={t('将本次开发需求和源码交给模型', 'Send request and source to the model')}>
            <Sparkles />{html ? t('生成修改版', 'Revise app') : t('生成轻应用', 'Generate app')}
          </Button>}
        </div>
      </form> : <small>{t('可在本机试用示例或编辑 HTML。联网并连接模型后可以按需求生成。',
        'Try an example or edit HTML locally. Connect a model online to generate an app.')}</small>}
      {error && <p className="vb-error" role="alert">{error}</p>}
      {!base && !html && <>
        <h2>{t('从本机示例开始', 'Start with an offline example')}</h2>
        <div className="widget-examples">
          {widgetExamples(!!host.calendar).map(({ title, html }) => <Button key={title} disabled={busy}
            onClick={() => check(html, t('从示例创建', 'Created from an example'))}>{title}</Button>)}
        </div>
      </>}
      <div className="widget-actions">
        <Button variant="ghost" disabled={busy} aria-expanded={editing} onClick={() => setEditing(value => !value)}>
          {editing ? t('收起源码', 'Hide source') : html ? t('编辑源码', 'Edit source') : t('粘贴 HTML', 'Paste HTML')}
        </Button>
        {stage && <span role="status">{status[stage]}</span>}
        {busy && stage !== 'publish' && <Button onClick={stop}><Square />{t('停止', 'Stop')}</Button>}
      </div>
      {editing && <div className="widget-code">
        <Textarea aria-label={t('轻应用 HTML 源码', 'App HTML source')} value={html} dir="ltr" spellCheck={false}
          autoCapitalize="off" rows={10} disabled={busy} maxLength={widgetLimits.html}
          onValueChange={value => { setChecked(undefined); setError(''); setHtml(value) }} />
        <Button disabled={busy || !html.trim()} onClick={() => check(html, request.trim() || t('手动编辑', 'Edited manually'))}>
          <RefreshCcw />{t('测试并预览', 'Test and preview')}
        </Button>
      </div>}
      {unsaved && <p role="alert" className="vb-error">{t('本机空间不足，开发草稿尚未保存。', 'Local draft could not be saved.')}</p>}
      {checked && <div className="widget-check" ref={preview}>
        <h2>{t('试用', 'Preview')} · {checked.source.title}</h2>
        <small role="status">{checked.repaired && t('已自动修复。', 'Repaired. ')}
          {t('已检查启动、', 'Tested startup, ')}{checked.tested}{t(' 项交互和重开。试用数据独立。', ' interactions and reload. Preview data is separate.')}</small>
        <Runtime id="preview" title={checked.source.title} html={checked.source.html}
          state={empty} preview readOnly={false} commit={async () => {}} onFailure={message => { setChecked(undefined); setError(message) }} />
        <Button variant="primary" disabled={busy || !sourceChanged} onClick={publish}
          data-agent-confirm={t('发布到本机并保留现有数据', 'Publish locally and keep existing data')}>
          <Check />{base ? t('发布新版本', 'Publish update') : t('保存到应用', 'Save to apps')}
        </Button>
      </div>}
    </>}
  </section>
}
