import { Timeline, TimelineItem, TimelineTime, TimelineTitle } from '@ui-sdk/react/timeline'
import type { ViewProps } from '../../contracts/index.ts'
import { Button } from '../../ui/controls'
import { getLocale, t } from '../../ui/i18n'
import { ArrowUpRight, Bell, CalendarDays, CheckCheck, ChevronRight, ListChecks, RefreshCcw } from '../../ui/icons'
import { editorNames, feedback, modeNames, stamp, statusName } from '../labels.tsx'
import { activeRun, type PendingCard, type Source } from '../types.ts'
import type { FollowUp, followUps } from './items.ts'

export function sourceName(source: Source) {
  return {
    chat: t('私人对话', 'Private chat'), settings: t('我的设置', 'My settings'), automatic: t('私人对话自动提取', 'Saved from private chat'),
  }[source.via]
}

function cardTitle(card: PendingCard) {
  switch (card.kind) {
    case 'calendar': return card.event.title
    case 'memory': return card.text
    case 'skill': return card.skill.name
    case 'goal': return card.goal.text
    case 'plan': return card.plan.text
  }
}

type Group = Exclude<keyof ReturnType<typeof followUps>, 'nextChange'>

function summary({ item, run }: FollowUp, group: Group) {
  if ('kind' in item) {
    const name = editorNames()[item.kind]
    const state = statusName(item.state)
    const label = item.state === 'pending' || item.state === 'waiting' ? t('有效至', 'Expires') : t('更新于', 'Updated')
    return { title: cardTitle(item), status: state + ' · ' + name, label }
  }
  const mode = item.mode === 'goal' ? t('分步目标', 'Step-by-step goal') : modeNames()[item.mode]
  if (group === 'issues') {
    const state = run?.delivery === 'failed' ? t('投递失败', 'Delivery failed') : statusName(run?.status ?? item.status)
    const error = run?.error ?? item.reason
    return { title: item.text, status: state + ' · ' + mode, hint: error && feedback(error) }
  }
  const step = item.mode === 'goal' && item.steps.find(step => step.completedAt === undefined)
  const hint = step && (step.blocker ? t('阻塞', 'Blocked') + ' · ' + step.blocker : t('下一步', 'Next step') + ' · ' + step.text)
  const status = run && activeRun(run) ? statusName(run.status) + ' · ' + mode : mode
  return { title: item.text, status, hint, label: group === 'deadlines' ? t('截止', 'Due') : undefined }
}

export type Selection = { type: 'card' | 'plan'; id: string; trigger: HTMLElement }

export function FollowUpList({ groups, zone, now, view, open }: {
  groups: ReturnType<typeof followUps>; zone: string; now: number; view: ViewProps; open: (selection: Selection) => void
}) {
  const sections = [
    { key: 'decisions', title: t('确认与设备操作', 'Approvals and devices'), Icon: Bell },
    { key: 'issues', title: t('需要处理', 'Needs attention'), Icon: RefreshCcw },
    { key: 'deadlines', title: t('临近截止', 'Goals due soon'), Icon: ListChecks },
    { key: 'agenda', title: t('今天的安排', 'Today’s tasks'), Icon: CalendarDays },
  ] as const
  const visible = sections.filter(section => groups[section.key].length)
  return <>
    <p className="follow-up-date">{new Date(now).toLocaleDateString(getLocale(), { dateStyle: 'full', timeZone: zone })} · {zone}</p>
    {!visible.length && <p className="follow-up-empty" role="status">
      <CheckCheck aria-hidden="true" size={28} />{t('暂时没有待跟进的事项', 'No follow-ups right now.')}
    </p>}
    {visible.map(({ key, title, Icon }) => <section key={key} className="follow-up-group" data-group={key}>
      <h3><Icon aria-hidden="true" size={18} />{title}</h3>
      <Timeline aria-label={title}>
        {groups[key].map(row => {
          const { item, at } = row
          const { id, source } = item
          const type = 'kind' in item ? 'card' : 'plan'
          const { title, status, label, hint } = summary(row, key)
          const time = stamp(at, zone)
          const origin = sourceName(source) + ' · ' + stamp(source.at, zone)
          return <TimelineItem key={id} value={id}>
            <TimelineTitle render={<div />}>
              <Button variant="plain" className="follow-up-open" aria-haspopup="dialog"
                aria-label={t('查看「' + title + '」', 'Review “' + title + '”') + ' · ' + status + ' · ' + time}
                aria-description={hint ? hint + ' · ' + origin : origin}
                onClick={event => open({ type, id, trigger: event.currentTarget })}>
                <span className="follow-up-meta">
                  <span>{status}</span>
                  <TimelineTime dateTime={new Date(at).toISOString()}>{label && label + ' '}{time}</TimelineTime>
                </span>
                <strong>{title}</strong>
                {hint && <span className="follow-up-hint">{hint}</span>}
                <span className="follow-up-origin">{origin}</span>
                <ChevronRight size={18} aria-hidden="true" />
              </Button>
            </TimelineTitle>
            {source.messageId && <Button variant="ghost" className="follow-up-chat"
              aria-label={t('查看「' + title + '」的原对话', 'View chat for “' + title + '”')}
              onClick={() => view.openRoom(source.roomId, source.messageId)}>
              {t('原对话', 'View chat')}<ArrowUpRight size={16} aria-hidden="true" />
            </Button>}
          </TimelineItem>
        })}
      </Timeline>
    </section>)}
  </>
}
