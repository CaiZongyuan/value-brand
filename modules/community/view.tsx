import { lazy, Suspense, useState } from 'react'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { ArrowUpRight, CalendarDays, Clock3, MapPin, MessageCircle, Plus } from '../../packages/ui/icons'
import { timeZone, type Activity, type ServicesPage } from './model.ts'
import { dateLabel, number, statusLabel } from './labels.tsx'
import { Loading, Quantity, SaveForm, chat, usePage } from './controls.tsx'
import { SharedContent, Transfer } from './handoff.tsx'
import { EventEntry } from './EventEntry.tsx'
// Unsplash License · https://images.unsplash.com/photo-1518998053901-5348d3961a04
import gallery from './gallery.jpg'
import './community.css'

export { Handoff } from './handoff.tsx'

const Admin = lazy(async () => ({ default: (await import('./admin.tsx')).Admin }))
const Appointments = lazy(() => import('./Appointments.tsx'))

function EventDetails({ event, fullDate = false }: { event: Activity; fullDate?: boolean }) {
  const date = new Date(event.start)
  const DateIcon = fullDate ? CalendarDays : Clock3
  return <div className="cm-details">
    <time dateTime={date.toISOString()}>
      <DateIcon size={16} aria-hidden="true" />
      {fullDate ? dateLabel(event.start) : date.toLocaleString(getLocale(), {
        weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone,
      })}
    </time>
    <span><MapPin size={16} aria-hidden="true" />{event.location}</span>
  </div>
}

function Booking({ event, view, close }: { event: Activity; view: ViewProps; close: () => void }) {
  const [cancel, setCancel] = useState(false)
  const [seats, setSeats] = useState<number | null>(event.seats || 1)
  const max = Math.min(4, event.remaining + event.seats)
  const path = '/events/' + encodeURIComponent(event.id) + '/book'
  if (cancel) return <SaveForm key="cancel" view={view} path={path} done={close} danger
    title={t('取消 ' + number(event.seats) + ' 席预约？', 'Cancel this booking?')}
    value={() => ({ version: event.version, seats: 0 })} cancel={() => setCancel(false)}
    label={t('确认取消预约', 'Cancel booking')} success={t('预约已取消', 'Booking canceled')}>
    <h3>{event.title}</h3>
    <EventDetails event={event} fullDate />
    <p>{t('取消后席位将重新开放。', 'Seats released for others to book · ' + number(event.seats))}</p>
  </SaveForm>
  return <SaveForm key="book" title={event.title} view={view} path={path} done={close}
    value={form => ({ version: event.version, seats: Number(form.get('quantity')) })}
    label={t('确认预约', 'Confirm booking')} success={t('已为你保留席位', 'Your seats are reserved')}>
    <div className="cm-booking">
      <EventDetails event={event} fullDate />
      <p>{event.description}</p>
    </div>
    <Quantity label={t('预约人数（含自己，最多 ' + number(max) + ' 人）', 'Party size including you · Up to ' + number(max))}
      initial={seats} change={setSeats} max={max} min={1} />
    {event.seats > 0 && <Button variant="ghost" className="cm-danger" onClick={() => setCancel(true)}>
      {t('取消这场预约', 'Cancel this booking')}
    </Button>}
  </SaveForm>
}

function EventItem({ event, select }: { event: Activity; select: () => void }) {
  const featured = event.id === 'gallery'
  const date = new Date(event.start)
  const remaining = number(event.remaining)
  const full = !event.seats && !event.remaining
  const action = event.seats ? t('已约 ' + number(event.seats) + ' 席 · 修改', 'Booked · ' + number(event.seats) + ' · Edit') :
    full ? t('已满席', 'Fully booked') : t('预约席位', 'Book seats')
  return <article className={featured ? 'cm-event cm-cover' : 'cm-event'}>
    <div className="cm-event-visual">
      {featured && <img src={gallery} alt={t('日光映入陈列着摄影作品的展厅', 'Sunlit photography gallery')} width="1200" height="900" />}
      <time className="cm-day" dateTime={date.toISOString()}>
        <span>{date.toLocaleDateString(getLocale(), { month: 'short', timeZone })}</span>
        {date.toLocaleDateString(getLocale(), { day: '2-digit', timeZone }).replace(/日$/, '')}
      </time>
    </div>
    <div className="cm-event-body">
      <span className="cm-accent">{event.category}</span>
      <h2>{event.title}</h2>
      <EventDetails event={event} />
      {featured && <p>{event.description}</p>}
    </div>
    <div className="cm-reserve">
      {!full && <span>{t('余 ' + remaining + ' 席', remaining + (event.remaining === 1 ? ' seat left' : ' seats left'))}</span>}
      <Button variant={featured ? 'primary' : 'outline'} disabled={full}
        aria-label={action + ' · ' + event.title} onClick={select}>{action}</Button>
    </div>
  </article>
}

function Services({ view }: { view: ViewProps }) {
  const [eventId, setEventId] = useState(() => {
    const id = new URLSearchParams(globalThis.location?.search).get('event')
    return id === '.' || id === '..' ? null : id
  })
  if (!eventId) return <ServiceList view={view} visit={setEventId} />
  return <>
    <div className="cm-heading">
      <Button variant="ghost" onClick={() => {
        const url = new URL(location.href)
        if (url.searchParams.has('event')) {
          url.searchParams.delete('event')
          history.replaceState(history.state, '', url)
        }
        setEventId(null)
      }}>{t('返回活动列表', 'Back to events')}</Button>
    </div>
    <EventEntry view={view} eventId={eventId} />
  </>
}

function ServiceList({ view, visit }: { view: ViewProps; visit: (id: string) => void }) {
  const { data, error, retry } = usePage<ServicesPage & { appointments?: boolean }>(view, '/api/community')
  const [booking, setBooking] = useState<Activity>()
  const [summary, setSummary] = useState<string>()
  if (!data) return <Loading error={error} retry={retry} />
  const { member, entries, events, tickets, visits = [] } = data
  const advisor = member.advisor
  const title = t('社群服务', 'Community services')
  return <>
    <div className="cm-services-heading">
      <h1>{title}</h1>
      {advisor && <Button variant="plain" className="cm-link" onClick={() => chat(view, advisor.id)}>
        <MessageCircle size={18} aria-hidden="true" /><span>{t('联系', 'Contact ') + advisor.name}</span></Button>}
    </div>
    {error && <Loading error={error} retry={retry} />}
    <Tabs defaultValue="events">
      <TabsList aria-label={title}>
        <TabsTab value="events">{t('活动预约', 'Events')}</TabsTab>
        <TabsTab value="benefits">{t('会员权益', 'Benefits')}</TabsTab>
        <TabsTab value="requests">{t('我的服务', 'My requests')}</TabsTab>
        {data.appointments && <TabsTab value="appointments">{t('教练预约', 'Coaching')}</TabsTab>}
      </TabsList>
      <TabsPanel value="events">
        {events.length === 0 && <p className="cm-meta">{t('近期暂无开放预约的活动。', 'No upcoming events are open for booking.')}</p>}
        {events.map(event => <EventItem key={event.id} event={event} select={() => setBooking(event)} />)}
        {visits.map(event => <div key={event.id} className="cm-line cm-between">
          <div><h2>{event.title}</h2><p className="cm-meta">{dateLabel(event.start)} · {event.location}</p></div>
          <Button aria-label={t('进入现场 · ', 'Event access · ') + event.title} onClick={() => visit(event.id)}>
            {t('进入现场', 'Open event')}
          </Button>
        </div>)}
      </TabsPanel>
      <TabsPanel value="benefits">
        <h2>{member.groupName}</h2>
        <div className="cm-benefits">
          {entries.filter(item => item.kind === 'benefit').map(item => <article key={item.id} className="cm-card">
            <h3>{item.title}</h3><p>{item.body}</p>
            {advisor && <Button variant="plain" className="cm-link" aria-label={t('咨询', 'Ask about ') + item.title}
              onClick={() => setSummary(t('我想使用「' + item.title + '」，请帮我协调。', 'Could you help me arrange “' + item.title + '”?'))}>
              {t('向顾问咨询', 'Ask advisor')}<ArrowUpRight size={16} aria-hidden="true" /></Button>}
          </article>)}
        </div>
        {entries.filter(item => item.kind === 'guide').map(item => <article className="cm-line" key={item.id}>
          <h3>{item.title}</h3><p>{item.body}</p></article>)}
        {!entries.length && <p className="cm-meta">{t('目前没有开放的会员权益或服务指引。', 'No benefits or guides are available yet.')}</p>}
      </TabsPanel>
      <TabsPanel value="requests">
        <div className="cm-between">
          <h2>{advisor ? t('专属顾问 · ', 'Personal advisor · ') + advisor.name : t('暂未分配专属顾问', 'No advisor assigned')}</h2>
          {advisor && <Button variant="primary" onClick={() => setSummary('')}><Plus size={16} aria-hidden="true" />{t('提交需求', 'New request')}</Button>}
        </div>
        {!tickets.length && <p className="cm-meta">{advisor ? t('提交后，可在这里查看顾问的处理进度。', 'Track your requests here after you send them.') :
          t('请联系社群管理员分配顾问。', 'Contact a community administrator to get an advisor.')}</p>}
        {tickets.map(ticket => <article className="cm-line" key={ticket.id}>
          <div className="cm-between">
            <h3>{ticket.advisor.name}</h3><span className="cm-status" data-status={ticket.status}>{statusLabel(ticket.status)}</span>
          </div>
          <SharedContent share={ticket} />
          <div className="cm-between">
            <span className="cm-meta">{dateLabel(ticket.createdAt)}</span>
            <Button variant="plain" className="cm-link" onClick={() => view.openRoom(ticket.roomId)}>
              {t('查看沟通记录', 'View conversation')}<ArrowUpRight size={16} aria-hidden="true" />
            </Button>
          </div>
        </article>)}
      </TabsPanel>
      {data.appointments && <TabsPanel value="appointments">
        <Suspense fallback={<Loading retry={retry} />}><Appointments view={view} /></Suspense>
      </TabsPanel>}
    </Tabs>
    {booking && <Booking view={view} event={booking} close={() => setBooking(undefined)} />}
    {summary !== undefined && <Transfer view={view} advisor={advisor} tickets={tickets} initial={summary} close={() => setSummary(undefined)} />}
  </>
}

export default function CommunityView(props: ViewProps & { section: 'services' | 'admin' }) {
  if (!props.community || (props.section === 'admin' && props.user.role !== 'admin')) return null
  const services = props.section === 'services'
  return <div className="cm-page cm-scope" key={props.user.id + ':' + props.section}>
    <div className={services ? 'cm-wrap cm-services' : 'cm-wrap'}>{services ? <Services view={props} /> :
      <Suspense fallback={<p role="status">{t('正在读取管理面板…', 'Loading admin panel…')}</p>}>
        <Admin view={props} />
      </Suspense>}
    </div>
  </div>
}
