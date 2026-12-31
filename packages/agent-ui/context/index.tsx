import { useRef, useState } from 'react'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import type { Conversation, ViewProps } from '../../contracts'
import type { ConversationRun, RunInsights } from '../../contracts/agent'
import { Button, IconButton, Modal } from '../../ui/controls'
import { ArrowLeft, ArrowRight, ArrowUpRight } from '../../ui/icons'
import { getLocale, t } from '../../ui/i18n'
import { RunUsage } from '../RunReport'
import { Content } from './Content'
import { History, Hotspots, LoadMore, ReplyStrip, stamp, type Filter } from './History'
import { Management } from './Management'
import { useRoundSelection, type RoundSelection } from './Requests'
import { useRun } from './useRun'

type Props = {
  view: ViewProps
  room: Conversation
  runs: ConversationRun[]
  more: boolean
  loadMore: () => Promise<void>
  close: () => void
  initialRunId?: string
  locate?: (replySeq: number) => void
}

type DetailTab = 'content' | 'usage'
type Tab = DetailTab | 'history' | 'hotspots' | 'manage'

// A newer list update can arrive before the matching request bodies.
function withDetails(brief: ConversationRun, detail: RunInsights) {
  const latest = brief.rounds?.at(-1)?.index ?? 0
  const fetched = detail.rounds?.at(-1)?.index ?? 0
  if (brief.status === 'running') {
    if (fetched > latest || (fetched === latest && detail.durationMs >= brief.durationMs)) return detail
  } else if (detail.status === brief.status) return detail
  const stored = new Map(detail.rounds?.map(round => [round.index, round]))
  return { ...brief, rounds: brief.rounds?.map(round => ({ ...stored.get(round.index), ...round })) }
}

function RunDetails({ brief, detail, reload, mode, selection, previous }: {
  brief: ConversationRun
  previous?: ConversationRun
  mode: DetailTab
  selection: RoundSelection
} & ReturnType<typeof useRun>) {
  if (detail === null) return <div className="vb-agent-pair">
    <p role="alert" className="vb-error">{t('暂时无法查看这次调用', 'Run details unavailable')}</p>
    <Button onClick={reload}>{t('重试', 'Retry')}</Button>
  </div>
  const run = detail ? withDetails(brief, detail) : brief
  if (mode === 'content') return <Content run={run} previous={previous?.context} pending={!detail}
    loadedThrough={detail?.rounds?.at(-1)?.index ?? 0} {...selection} />
  return <>
    {!detail && <p role="status">{t('正在读取调用记录…', 'Loading run…')}</p>}
    <RunUsage run={run} loading={!detail} {...selection} />
  </>
}

function Dashboard({ view, room, runs, more, loadMore, initialRunId, close, locate }: Props) {
  const canManage = room.ownerId === view.user.id && (room.kind === 'main' || room.kind === 'topic')
  const firstTab = canManage ? 'content' : 'usage'
  const [tab, setTab] = useState<Tab>(firstTab)
  const [managed, setManaged] = useState(false)
  const [selection, select] = useState(initialRunId)
  const [filter, setFilter] = useState<Filter>()
  const tabs = useRef<HTMLDivElement>(null)
  const target = selection ?? runs[0]?.runId
  const index = runs.findIndex(run => run.runId === target)
  const run = runs[index]
  const jumpLabel = run && t('在对话中定位回复 ', 'Go to reply ') + '#' + run.replySeq
  const timestamp = run && <time aria-live="polite" title={stamp(run)}>
    <span>{new Date(run.createdAt).toLocaleDateString(getLocale(), { dateStyle: 'short' })}</span>
    <span>{new Date(run.createdAt).toLocaleTimeString(getLocale(), { timeStyle: 'short' })} · {index === 0 && t('最新 ', 'Latest ')}#{run.replySeq}</span>
  </time>
  const record = useRun(view.api, tab === 'usage' || tab === 'content' ? run : undefined)
  const round = useRoundSelection(target)
  const detailTabs: DetailTab[] = canManage ? ['content', 'usage'] : ['usage']
  const pagination = more && <LoadMore loadMore={loadMore} />
  function navigate(next: Tab) {
    setTab(next)
    if (next === 'manage') setManaged(true)
    const body = tabs.current?.closest('.vb-modal-body')
    if (body) body.scrollTop = 0
  }
  function jump(next: Tab) {
    navigate(next)
    tabs.current?.querySelector<HTMLElement>('[data-tab="' + next + '"]')?.focus()
  }
  return <Modal wide title={t('上下文', 'Context')} onClose={close}>
    <Tabs<Tab> className="vb-agent-panel vb-ctx" activation="manual" value={tab} onValueChange={next => next && navigate(next)}>
      <TabsList ref={tabs} aria-label={t('上下文视图', 'Context views')}>
        {canManage && <TabsTab data-tab="content" value="content">{t('内容', 'Content')}</TabsTab>}
        <TabsTab data-tab="usage" value="usage">{t('用量', 'Usage')}</TabsTab>
        <TabsTab data-tab="history" value="history">{t('历史', 'History')}</TabsTab>
        <TabsTab value="hotspots">{t('热点', 'Hotspots')}</TabsTab>
        {canManage && <TabsTab value="manage">{t('管理', 'Manage')}</TabsTab>}
      </TabsList>
      {detailTabs.map(mode => <TabsPanel key={mode} value={mode}>
        <div className="vb-ctx-stack vb-ctx-detail">
          {run ? <>
            <div className="vb-ctx-navigation">
              <div className="vb-agent-pair vb-run-nav">
                <IconButton aria-label={t('较早一次', 'Previous run')} disabled={!runs[index + 1]}
                  onClick={() => select(runs[index + 1].runId)}><ArrowLeft /></IconButton>
                {locate ? <Button variant="ghost" className="vb-ctx-locate" onClick={() => locate(run.replySeq)}
                  aria-label={jumpLabel} title={jumpLabel}>{timestamp}<ArrowUpRight size={16} /></Button> : timestamp}
                <IconButton aria-label={t('较新一次', 'Next run')} disabled={index === 0}
                  onClick={() => select(index === 1 ? undefined : runs[index - 1].runId)}><ArrowRight /></IconButton>
              </div>
              {mode === 'content' && runs.length > 1 && <ReplyStrip runs={runs} current={run} select={select} />}
            </div>
            <RunDetails key={run.runId} brief={run} previous={runs[index + 1]} mode={mode} selection={round} {...record} />
            {index === runs.length - 1 && pagination}
          </> : <>
            <p role="status">{target ? t('已加载的历史中没有这次调用。', 'This run is outside the loaded history.')
              : t('暂无调用记录', 'No runs yet')}</p>
            {target && runs.length > 0 && <Button onClick={() => select(undefined)}>{t('查看最新调用', 'View latest run')}</Button>}
            {pagination}
          </>}
        </div>
      </TabsPanel>)}
      <TabsPanel value="history">
        <div className="vb-ctx-stack">
          <History runs={runs} selected={target} filter={filter} clear={() => setFilter(undefined)}
            select={id => { select(id); jump(firstTab) }} />
          {pagination}
        </div>
      </TabsPanel>
      <TabsPanel value="hotspots">
        <div className="vb-ctx-stack">
          <Hotspots runs={runs} filter={choice => { setFilter(choice); jump('history') }} />
          {pagination}
        </div>
      </TabsPanel>
      {canManage && <TabsPanel value="manage" keepMounted>
        {managed && <Management api={view.api} path={'/api/conversations/' + encodeURIComponent(room.id) + '/context'} />}
      </TabsPanel>}
    </Tabs>
  </Modal>
}

export default function ContextPanel(props: Props) {
  const { view, room } = props
  const scope = JSON.stringify([view.user.id, room.id, room.kind, room.ownerId])
  return <Dashboard key={scope} {...props} />
}
