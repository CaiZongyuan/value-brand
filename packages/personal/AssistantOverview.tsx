import { useState } from 'react'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { streamingStatus, ToolProgress } from '../agent-ui/tools'
import type { Conversation, Message, ViewProps } from '../contracts'
import { Button } from '../ui/controls'
import { ArrowUpRight, CheckCheck, ChevronRight, Clock3, MessageCircle, Square } from '../ui/icons'
import { t } from '../ui/i18n'
import { followUps } from './follow-up/items'
import type { Selection } from './follow-up/list'
import { feedback, stamp, statusName } from './labels'
import type { Dashboard, Execution, Plan } from './types'
import { LoadError, MemoryList, PersonalDetails, usePersonal } from './view'

type Props = {
  view: ViewProps
  rooms: Conversation[]
  tab?: string
  select: (tab: string) => void
  working?: Message
  showTools: boolean
  stop: () => void
  controlling: boolean
}

function outcome(run: Execution) {
  if (run.delivery === 'failed') return t('投递失败', 'Delivery failed')
  if (run.error) return feedback(run.error)
  if (run.matched === false) return t('暂未满足条件', 'No match yet')
  return run.result || statusName(run.status)
}

function TaskList({ data, open }: { data: Dashboard; open: (item: Selection) => void }) {
  const latest = new Map<string, Execution>()
  for (const run of data.runs) {
    if (!latest.has(run.planId)) latest.set(run.planId, run)
  }
  if (!data.plans.length) return <p className="assistant-empty">
    {t('可以请助手在有余票时提醒你，或每周整理活动。', 'Ask for a reminder when tickets appear or a weekly roundup.')}
  </p>
  return <div className="assistant-rows">
    {data.plans.map(plan => {
      const last = latest.get(plan.id)
      return <Button key={plan.id} variant="plain" className="assistant-row" aria-haspopup="dialog"
        onClick={event => open({ type: 'plan', id: plan.id, trigger: event.currentTarget })}>
        <Clock3 size={18} />
        <span>
          <small>{statusName(plan.status)}</small>
          <strong>{plan.text}</strong>
          {last && <span className="assistant-excerpt">{outcome(last)}</span>}
          {plan.status === 'active' && plan.next !== null && <small>
            {t('下次', 'Next')} · {stamp(plan.next, plan.zone)} · {plan.zone}
          </small>}
        </span>
        <ChevronRight size={16} />
      </Button>
    })}
  </div>
}

function Recent({ rooms, view, data, open }: Pick<Props, 'rooms' | 'view'> & {
  data: Dashboard; open: (item: Selection) => void
}) {
  const privateRooms = rooms.filter(room => room.ownerId === view.user.id && (room.kind === 'main' || room.kind === 'topic'))
  const plans = new Map(data.plans.map(plan => [plan.id, plan]))
  const updates = data.runs.flatMap(run => {
    const plan = plans.get(run.planId)
    if (!plan) return []
    return [{ run, plan, time: run.finished ?? run.started ?? run.scheduled }]
  }).sort((a, b) => b.time - a.time).slice(0, 5)
  const chats = privateRooms.filter(room => room.preview).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6)
  if (!updates.length && !chats.length) return <p className="assistant-empty">
    {t('开始对话后，可以在这里回看进展。', 'Your recent conversations and progress will appear here.')}
  </p>

  function review(plan: Plan, run: Execution, trigger: HTMLElement) {
    if (run.messageId) view.openRoom(plan.source.roomId, run.messageId)
    else open({ type: 'plan', id: plan.id, trigger })
  }
  return <div className="assistant-rows">
    {!!updates.length && <h3>{t('最近执行', 'Recent runs')}</h3>}
    {updates.map(({ run, plan, time }) => <Button variant="plain" className="assistant-row" key={run.id}
      onClick={event => review(plan, run, event.currentTarget)}>
      {run.status === 'succeeded' ? <CheckCheck size={18} /> : <Clock3 size={18} />}
      <span>
        <strong>{plan.text}</strong>
        <span className="assistant-excerpt">{outcome(run)}</span>
        <small>{stamp(time, data.notifications.zone)}</small>
      </span>
      {run.messageId ? <ArrowUpRight size={16} /> : <ChevronRight size={16} />}
    </Button>)}
    {!!chats.length && <h3>{t('最近对话', 'Recent chats')}</h3>}
    {chats.map(room => <Button variant="plain" className="assistant-row" key={room.id} onClick={() => view.openRoom(room.id)}>
      <MessageCircle size={18} />
      <span>
        <strong>{room.kind === 'main' ? t('主对话', 'Main chat') : room.title}</strong>
        <span className="assistant-excerpt">{room.preview}</span>
        <small>{stamp(room.updatedAt, data.notifications.zone)}</small>
      </span>
      <ArrowUpRight size={16} />
    </Button>)}
  </div>
}

function Sections({ data, view, send, select, tab, rooms }: Props & {
  data: Dashboard; send: ReturnType<typeof usePersonal>['send']
}) {
  const [initial] = useState(() => {
    const { decisions, issues } = followUps(data, Date.now())
    return decisions.length || issues.length ? 'followups' : 'activity'
  })
  const tabs = {
    followups: t('待跟进', 'Follow-ups'), activity: t('动态', 'Activity'), tasks: t('任务', 'Tasks'), memory: t('记忆', 'Memory'),
  }
  const current = tab ?? initial
  return <Tabs className="assistant-sections" value={current} onValueChange={value => value && select(value)}>
    <TabsList aria-label={t('助手主页', 'Assistant profile')}>
      {Object.entries(tabs).map(([id, label]) => <TabsTab key={id} value={id}>{label}</TabsTab>)}
    </TabsList>
    <TabsPanel value="followups"><PersonalDetails {...{ data, view, send }} /></TabsPanel>
    <TabsPanel value="activity"><PersonalDetails {...{ data, view, send }}>
      {open => <Recent {...{ rooms, view, data, open }} />}
    </PersonalDetails></TabsPanel>
    <TabsPanel value="tasks"><PersonalDetails {...{ data, view, send }}>
      {open => <TaskList data={data} open={open} />}
    </PersonalDetails></TabsPanel>
    <TabsPanel value="memory"><PersonalDetails {...{ data, view, send }}>
      {(_, edit) => <div><MemoryList {...{ data, view, send, edit }} /></div>}
    </PersonalDetails></TabsPanel>
  </Tabs>
}

export default function AssistantOverview(props: Props) {
  const { view, working, controlling, stop, showTools } = props
  const { result, error, retry, send } = usePersonal<Dashboard>(view, '/api/personal', true)
  return <div className="personal-ui assistant-overview">
    {working && <section className="assistant-live">
      <div className="personal-row personal-between">
        <h3>{working.toolSteps?.length ? t('本次进展', 'Current progress') : streamingStatus(working)}</h3>
        <Button variant="ghost" disabled={controlling} onClick={stop}>
          <Square size={14} />{t('停止本次', 'Stop run')}
        </Button>
      </div>
      {showTools && !!working.toolSteps?.length && <ToolProgress steps={working.toolSteps} detailed />}
    </section>}
    {error && <LoadError {...{ error, retry }} />}
    {result && !error && <Sections {...props} data={result} send={send} />}
    {!error && !result && <p role="status" className="assistant-empty">{t('正在加载…', 'Loading…')}</p>}
  </div>
}
