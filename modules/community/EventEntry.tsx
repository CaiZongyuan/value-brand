import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { Loading, usePage } from './controls.tsx'
import { dateLabel, number } from './labels.tsx'
import type { EventVisit } from './model.ts'
import { EventPolls } from './Polls.tsx'

export function EventEntry({ view, eventId }: { view: ViewProps; eventId: string }) {
  const { data, error, retry } = usePage<EventVisit>(view, '/api/community/events/' + encodeURIComponent(eventId))
  if (!data || error) return <Loading error={error} retry={retry} />
  return <article className="cm-stack">
    <h1>{data.title}</h1>
    <p className="cm-meta">{dateLabel(data.start)} · {data.location}</p>
    <div className="cm-share">
      <h2>{data.checkedIn ? t('已签到', 'Checked in') : t('参与条件', 'How to participate')}</h2>
      <p>{view.user.name} · {view.user.id}</p>
      {data.checkedIn ? <p>{t('已约 ' + number(data.seats) + ' 席，到场 ' + number(data.attendees) + ' 人。',
        number(data.seats) + ' seats booked · ' + number(data.attendees) + ' checked in.')}</p> :
        <p>{data.seats ? t('已约 ' + number(data.seats) + ' 席，请向现场管理员出示此页核销签到。',
          number(data.seats) + ' seats booked. Show this page to the event staff to check in.') :
          t('此账号没有有效预约。请用报名账号登录并在现场签到。',
            'No active booking for this account. Sign in with the booking account and check in at the venue.')}</p>}
      <p className="cm-meta">{t('现场投票限已签到且能看到群内投票消息的会员，每个账号一票。',
        'Each checked-in account can vote once if it can see the poll in the group.')}</p>
      <div><Button onClick={retry}>{t('刷新签到状态', 'Refresh check-in status')}</Button></div>
    </div>
    {data.checkedIn && <EventPolls view={view} eventId={eventId} />}
  </article>
}
