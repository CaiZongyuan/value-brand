import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '../../ui/controls'
import { Check, ChevronDown, Square } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { Runtime } from './Runtime'
import { build, message, publishPreview } from './inline-development'
import type { InlineLink } from './inline'
import { getWidget, saveWidgetState, subscribeWidgets } from './store'
import { hasTopic, openDevelopment, recentRequests, type DevelopmentSession } from './topics'
import type { Widget, WidgetHost, WidgetState } from './types'
import './widgets.css'

type Props = {
  host: WidgetHost
  link: InlineLink
  request: string
  update: (link: InlineLink) => void
  open: () => void
}

const empty = {}

export function InlineApp(props: Props) {
  const { host: { scope }, link: { id } } = props
  const [record, setRecord] = useState<{ session: DevelopmentSession; base?: Widget }>()
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  useEffect(() => {
    let active = true
    async function load() {
      const base = await getWidget(scope, id)
      if (!active) return
      if (!base && !hasTopic(scope, id)) throw new Error(t('本机应用已删除。', 'This local app was deleted.'))
      setRecord({ base, session: openDevelopment(scope, base, id) })
    }
    void load().catch(reason => { if (active) setError(message(reason)) })
    return () => { active = false }
  }, [scope, id, revision])
  if (error) return <p className="inline-hint" role="alert">{error}</p>
  if (!record) return <p role="status">{t('正在打开…', 'Opening…')}</p>
  return <Card {...props} {...record} onReload={() => { setRecord(undefined); reload(value => value + 1) }} />
}

function Card({ host, link, request, update, open, session, base, onReload }: Props & {
  session: DevelopmentSession; base?: Widget; onReload: () => void
}) {
  const { topic, unsaved } = useSyncExternalStore(session.subscribe, session.read)
  const { scope } = host
  const { id, preview, turns } = topic
  const last = turns.at(-1)
  const running = last?.status === 'working'
  const [app, setApp] = useState(base)
  const latest = useRef(base)
  const writing = useRef(false)
  const [conflict, setConflict] = useState(false)
  const [expanded, expand] = useState(false)
  const [official, showOfficial] = useState(link.kind === 'use')
  const [busy, setBusy] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [error, setError] = useState('')
  const [failed, setFailed] = useState(false)
  const controller = useRef<AbortController>(undefined)
  const current = app?.versions.at(-1)
  const ready = !!preview && topic.sourceDraft === undefined && last?.status === 'ready'
  const candidate = !!current && ready && !official
  const installed = !!current && !candidate
  const title = installed ? current.title : topic.title
  const html = installed ? current.html : preview ? topic.html : ''
  const ask = link.status === 'ask'
  const retry = (last?.status === 'failed' || last?.status === 'stopped') && !!topic.prompt
  const previous = recentRequests(topic)
  const disable = busy || publishing || running || unsaved || conflict

  useEffect(() => {
    let active = true
    const refresh = async () => {
      if (!latest.current || writing.current || controller.current) return
      const saved = await getWidget(scope, id)
      if (!active || writing.current || controller.current) return
      if (!saved || saved.revision > latest.current.revision) setConflict(true)
    }
    const unsubscribe = subscribeWidgets(scope, () => void refresh().catch(reason => setError(message(reason))))
    return () => { active = false; unsubscribe(); controller.current?.abort() }
  }, [scope, id])

  async function commit(state: WidgetState) {
    writing.current = true
    try {
      const saved = await saveWidgetState(scope, latest.current!, state)
      latest.current = saved
      setApp(saved)
    } finally { writing.current = false }
  }

  async function publish() {
    if (disable || controller.current || !ready || failed) return
    const task = new AbortController()
    controller.current = task
    setPublishing(true)
    setError('')
    try {
      const saved = await publishPreview(session, task.signal)
      latest.current = saved
      setApp(saved)
    } catch (reason) { setError(message(reason)) }
    finally { controller.current = undefined; setPublishing(false) }
  }

  function generate() {
    if (!host.develop || disable) return
    try {
      session.checkCurrent()
      if (ask) update({ id, kind: link.kind })
      showOfficial(false)
      setError('')
      setFailed(false)
      void build(session, host.develop, ask ? request : last!.request)
    } catch (reason) { setError(message(reason)) }
  }

  return <section className="inline-app" data-expanded={expanded || undefined} aria-label={title}>
    <header>
      <strong dir="auto">{title}</strong>
      {current && <small>{candidate ? t('新版试用', 'Preview update') : 'v' + current.version}</small>}
      {html && <Button variant="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        {expanded ? t('收起', 'Collapse') : t('展开', 'Expand')}<ChevronDown size={16} />
      </Button>}
    </header>
    {link.status === 'entered' && <small role="status">{t('已记入本机账本。', 'Recorded in your local ledger.')}</small>}
    {link.status === 'manual' && <small>{t('请在下方填写并确认这笔消费。', 'Enter and confirm the expense below.')}</small>}
    {link.status === 'declined' && <small>{t('已取消这次修改。', 'Revision canceled.')}</small>}
    {running && <div role="status">
      {last.steps.at(-1) === 'check' ? t('正在检查启动和交互…', 'Checking startup and controls…')
        : last.steps.at(-1) === 'repair' ? t('正在修复…', 'Repairing…') : t('正在编写应用…', 'Writing app…')}
      {!!last.characters && <small>{last.characters}{t(' 字符', ' characters')}</small>}
      <Button onClick={() => session.stop()}><Square size={14} />{t('停止生成', 'Stop generation')}</Button>
    </div>}
    {(unsaved || conflict) && <div role="alert">
      {t('本机空间不足或应用已在别处修改。', 'Storage is full or this app changed elsewhere.')}
      <Button onClick={onReload}>{t('重新打开', 'Reopen')}</Button>
    </div>}
    {(error || last?.error) && <p className="vb-error" role="alert">{error || last?.error}</p>}
    {(ask || retry) && !running && <div>
      {!ask && last && last.request !== request && <p dir="auto">{last.request}</p>}
      <small>{t('本次需求', 'Request')}{(topic.sourceDraft ?? topic.html) && t('、当前源码', ', current source')}
        {!!previous.length && t('和最近 ' + previous.length + ' 条开发需求', ' and ' + previous.length + ' recent development requests')}
        {' → '}<bdi>{host.modelLabel}</bdi>{t('。使用记录留在本机。自动修复一次可能额外计费。', '. Records stay here. One retry may incur charges.')}
      </small>
      {host.develop && <Button disabled={disable} variant="primary" onClick={generate}
        data-agent-confirm={t('向开发模型发送所列材料 · ', 'Send listed materials to ') + host.modelLabel}>
        {ask ? link.kind === 'create' ? t('继续生成', 'Resume generation') : t('发送并生成修改版', 'Send and revise')
          : t('重新生成', 'Retry generation')}
      </Button>}
      {ask && <Button disabled={publishing} onClick={() => update({ id, kind: link.kind, status: 'declined' })}>
        {link.kind === 'create' ? t('取消生成', 'Cancel generation') : t('取消修改', 'Cancel revision')}</Button>}
    </div>}
    {html && <Runtime key={installed ? 'installed' : 'trial'} host={host} id={id} title={title} html={html}
      state={app?.state ?? topic.trial ?? empty} preview={!installed} readOnly={publishing || conflict || (!app && running)}
      commit={commit} onBusy={value => { setBusy(value); if (value) setFailed(false) }} onTrial={app ? undefined : session.saveTrial}
      onFailure={() => setFailed(true)} />}
    {ready && !installed && <small>{t('启动、' + preview.tested + ' 项交互和重开检查通过。', 'Startup, ' + preview.tested + ' interactions and reload passed. ')}</small>}
    <small>{candidate ? t('试用副本使用模拟服务，发布时沿用正式版最新记录。', 'Preview uses simulated services. Publishing keeps the latest live records.')
      : installed ? t('已保存到应用 · 记录保存在本机', 'Saved to apps · Records stay on this device')
      : t('试用输入保存在本机，保存到应用后可离线使用。', 'Trial entries stay here. Save the app for offline use.')}
      {host.server && t(' 对话中发送的文字会同步到实例。', ' Chat messages sync to your server.')}
    </small>
    <footer>
      {ready && !installed && <Button variant="primary" disabled={disable || failed} onClick={publish}
        data-agent-confirm={t('发布到本机并保留现有记录', 'Publish locally and keep existing records')}>
        <Check size={16} />{current ? t('发布新版本', 'Publish update') : t('保存到应用', 'Save to apps')}
      </Button>}
      {ready && app && <>
        <Button disabled={disable} onClick={() => { showOfficial(!official); setFailed(false) }}>
          {official ? t('试用新版', 'Try update') : t('使用正式版', 'Use live version')}</Button>
        <Button disabled={disable} data-agent-confirm={t('丢弃未发布的修改', 'Discard unpublished changes')} onClick={() => {
          try { session.discard(app); setError('') } catch (reason) { setError(message(reason)) }
        }}>{t('放弃新版', 'Discard update')}</Button>
      </>}
      <Button variant="ghost" disabled={busy || publishing} onClick={open}>{t('开发与版本', 'Edit & versions')}</Button>
    </footer>
  </section>
}
