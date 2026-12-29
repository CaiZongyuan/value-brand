import { useEffect, useRef, useState } from 'react'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import type { Api, Conversation, ViewProps } from '../../contracts'
import type { ConversationRun, RunInsights } from '../../contracts/agent'
import { Button, IconButton, Modal } from '../../ui/controls'
import { ArrowLeft, ArrowRight } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { RunSummary } from '../RunReport'
import { ToolProgress } from '../tools'
import { History, Hotspots, LoadMore, stamp, type Filter } from './History'
import { Management } from './Management'
import { Requests } from './Requests'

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

type Tab = 'usage' | 'history' | 'hotspots' | 'manage'

// Live list updates carry timings and usage, but only the detail endpoint includes item metadata.
function withItems(brief: ConversationRun, detail: RunInsights) {
  const latest = brief.rounds?.at(-1)?.index ?? 0
  const fetched = detail.rounds?.at(-1)?.index ?? 0
  if (brief.status === 'running') {
    if (fetched > latest || (fetched === latest && detail.durationMs >= brief.durationMs)) return detail
  } else if (detail.status === brief.status) return detail
  const items = new Map(detail.rounds?.map(round => [round.index, round.items]))
  return { ...brief, rounds: brief.rounds?.map(round => ({ ...round, items: items.get(round.index) })) }
}

function useRun(api: Api, brief?: ConversationRun) {
  const [result, setResult] = useState<{ api: Api; runId: string; detail: RunInsights | null }>()
  const [attempt, retry] = useState(0)
  const runId = brief?.runId
  const latest = brief?.rounds?.at(-1)
  useEffect(() => {
    setResult(previous => previous?.api === api && previous.runId === runId ? previous : undefined)
    if (!runId) return
    let active = true
    api<RunInsights>('/api/agent/runs/' + encodeURIComponent(runId)).then(detail => {
      if (active) setResult({ api, runId, detail: detail.runId === runId ? detail : null })
    }).catch(() => {
      if (active) setResult({ api, runId, detail: null })
    })
    return () => { active = false }
  }, [api, runId, brief?.status, latest?.index, latest?.status, attempt])
  return {
    detail: result?.api === api && result.runId === runId ? result.detail : undefined,
    reload() { setResult(undefined); retry(value => value + 1) },
  }
}

function RunDetails({ brief, detail, reload }: { brief: ConversationRun } & ReturnType<typeof useRun>) {
  if (detail === null) return <div className="vb-agent-pair">
    <p role="alert" className="vb-error">{t('暂时无法查看这次调用', 'Run details unavailable')}</p>
    <Button onClick={reload}>{t('重试', 'Retry')}</Button>
  </div>
  const run = detail ? withItems(brief, detail) : brief
  return <>
    {!detail && <p role="status">{t('正在读取调用记录…', 'Loading run…')}</p>}
    <RunSummary run={run} />
    <Requests run={run} loading={!detail} />
    {!!run.tools.length && <section>
      <h3>{t('工具步骤', 'Tool steps')}</h3>
      <ToolProgress steps={run.tools} detailed />
    </section>}
  </>
}

function Dashboard({ view, room, runs, more, loadMore, initialRunId, close, locate }: Props) {
  const canManage = room.ownerId === view.user.id && (room.kind === 'main' || room.kind === 'topic')
  const [tab, setTab] = useState<Tab>('usage')
  const [managed, setManaged] = useState(false)
  const [selection, select] = useState(initialRunId)
  const [filter, setFilter] = useState<Filter>()
  const tabs = useRef<HTMLDivElement>(null)
  const target = selection ?? runs[0]?.runId
  const index = runs.findIndex(run => run.runId === target)
  const run = runs[index]
  const record = useRun(view.api, tab === 'usage' ? run : undefined)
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
        <TabsTab data-tab="usage" value="usage">{t('用量', 'Usage')}</TabsTab>
        <TabsTab data-tab="history" value="history">{t('历史', 'History')}</TabsTab>
        <TabsTab value="hotspots">{t('热点', 'Hotspots')}</TabsTab>
        {canManage && <TabsTab value="manage">{t('管理', 'Manage')}</TabsTab>}
      </TabsList>
      <TabsPanel value="usage">
        <div className="vb-ctx-stack">
          {run ? <>
            <div className="vb-agent-pair vb-run-nav">
              <IconButton aria-label={t('较早一次', 'Previous run')} disabled={!runs[index + 1]}
                onClick={() => select(runs[index + 1].runId)}><ArrowLeft /></IconButton>
              <time aria-live="polite">{stamp(run)} · {index === 0 ? t('最新', 'Latest') : '#' + run.replySeq}</time>
              <IconButton aria-label={t('较新一次', 'Next run')} disabled={index === 0}
                onClick={() => select(index === 1 ? undefined : runs[index - 1].runId)}><ArrowRight /></IconButton>
            </div>
            {locate && <Button variant="ghost" className="vb-ctx-locate" onClick={() => locate(run.replySeq)}>
              {t('在对话中定位回复 ', 'Go to reply ')}#{run.replySeq}
            </Button>}
            <RunDetails key={run.runId} brief={run} {...record} />
          </> : <>
            <p role="status">{target ? t('已加载的历史中没有这次调用。', 'This run is outside the loaded history.')
              : t('暂无调用记录', 'No runs yet')}</p>
            {target && runs.length > 0 && <Button onClick={() => select(undefined)}>{t('查看最新调用', 'View latest run')}</Button>}
            {pagination}
          </>}
        </div>
      </TabsPanel>
      <TabsPanel value="history">
        <div className="vb-ctx-stack">
          <History runs={runs} selected={target} filter={filter} clear={() => setFilter(undefined)}
            select={id => { select(id); jump('usage') }} />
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
