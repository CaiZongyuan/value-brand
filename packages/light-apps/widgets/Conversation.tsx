import { useLayoutEffect, useRef } from 'react'
import { Button } from '../../ui/controls'
import { Check, Clock3, LoaderCircle, RefreshCcw, Sparkles, Square, X } from '../../ui/icons'
import { getLocale, t } from '../../ui/i18n'
import type { Step, Turn } from './topics'

function stepName(step: Step, turn: Turn, active: boolean) {
  switch (step) {
    case 'generate': return active ? t('正在编写应用', 'Writing app') : t('编写应用', 'Write app')
    case 'repair': return active ? t('正在修复', 'Repairing') : t('自动修复', 'Auto-repair')
    case 'check': return active ? t('正在检查启动和交互', 'Testing startup and controls')
      : turn.tested !== undefined ? t('启动、' + turn.tested + ' 项交互和重开通过', 'Passed startup, ' + turn.tested + ' interactions and reload')
      : t('本机检查', 'Local checks')
    case 'publish': return t('已保存到本机', 'Saved on device') + ' · v' + turn.version
  }
}

function Features({ turn, previous }: { turn: Turn; previous?: Turn }) {
  if (!turn.features?.length) return null
  const added = turn.features.filter(name => !previous?.features?.includes(name)).slice(0, 4)
  if (!added.length) return null
  const list = new Intl.ListFormat(getLocale()).format(added)
  return <p className="dev-features">{previous?.features?.length
    ? t('这版新增了' + list + '。', 'New in this version: ' + list + '.')
    : t('可以试试' + list + '。', 'Try ' + list + '.')}</p>
}

function Work({ turn }: { turn: Turn }) {
  const active = turn.status === 'working'
  const last = turn.steps.length - 1
  return <ol className="dev-steps">
    {turn.steps.map((step, index) => {
      const current = index === last
      const failed = current && turn.status === 'failed'
      const stopped = current && turn.status === 'stopped'
      const pending = current && active
      const Icon = pending ? LoaderCircle : failed ? X : stopped ? Square : turn.steps[index + 1] === 'repair' ? RefreshCcw : Check
      return <li key={index} data-active={pending || undefined} data-failed={failed || undefined}>
        <Icon size={15} aria-hidden="true" />
        <span>{turn.steps[index + 1] === 'repair' ? t('需要修正', 'Needs revision') + ' · ' +
          (turn.reason ?? t('首次检查未通过', 'First check failed')) : stepName(step, turn, pending)}</span>
        {step === 'generate' && !!turn.characters && <small>{turn.characters.toLocaleString(getLocale())}{t(' 字符', ' chars')}</small>}
        {step === 'repair' && !!turn.repairCharacters && <small>{turn.repairCharacters.toLocaleString(getLocale())}{t(' 字符', ' chars')}</small>}
      </li>
    })}
  </ol>
}

export function Conversation({ turns, busy, retry, openPreview }: {
  turns: Turn[]; busy: boolean; retry: () => void; openPreview: () => void
}) {
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const last = turns.at(-1)
  useLayoutEffect(() => { follow.current = true }, [turns.length])
  useLayoutEffect(() => {
    if (feed.current && follow.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [last?.steps.length, last?.status, turns.length])
  return <div className="dev-feed" ref={feed} role="log" aria-label={t('开发对话', 'Development chat')}
    onScroll={event => {
      const node = event.currentTarget
      follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 48
    }}>
    {!last && <div className="dev-welcome">
      <Sparkles size={24} />
      <h2>{t('想做一个什么应用？', 'What would you like to build?')}</h2>
      <p>{t('说说你想记录什么、怎么算，或者先试一个示例。', 'Describe what to track or calculate, or try an example.')}</p>
    </div>}
    {turns.map((turn, index) => <article className="dev-turn" key={turn.at + '-' + index}>
      <p className="dev-request" dir="auto">{turn.request}</p>
      <div className="dev-byline"><Sparkles size={16} /><strong>{t('开发助手', 'App assistant')}</strong>
        <time dateTime={new Date(turn.at).toISOString()}>{new Date(turn.at).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })}</time>
        {turn.elapsed !== undefined && turn.elapsed >= 1000 && <small>{Math.round(turn.elapsed / 1000)} s</small>}
      </div>
      <Work turn={turn} />
      <Features turn={turn} previous={turns.slice(0, index).findLast(item => item.features)} />
      {(turn.status === 'ready' || turn.status === 'published') && <div className="dev-outcome">
        {turn.edits ? t('已修改 ' + turn.edits + ' 处。', 'Applied ' + turn.edits + ' edits.') : null}
        {turn === last && turn.status === 'ready' && <Button variant="ghost" onClick={openPreview}>{t('试用这一版', 'Try this revision')}</Button>}
      </div>}
      {turn.status === 'stopped' && <p className="dev-outcome"><Clock3 size={15}/>{t('已停止，可继续修改需求。', 'Stopped. You can revise the request.')}</p>}
      {turn.error && <p role={turn === last ? 'alert' : undefined} className="vb-error">{turn.error}</p>}
      {turn === last && !busy && (turn.status === 'failed' || turn.status === 'stopped') &&
        <Button variant="ghost" onClick={retry}><RefreshCcw size={16} />{t('重新编辑这条需求', 'Edit this request')}</Button>}
    </article>)}
  </div>
}
