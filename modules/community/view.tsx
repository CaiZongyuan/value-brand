import { useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { ArrowUpRight, CalendarDays, MapPin, MessageCircle, Plus } from 'lucide-react'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { dateLabel, timeZone, type Activity, type ServicesPage } from './model.ts'
import { Loading, Modal, Quantity, SaveForm, chat, usePage } from './controls.tsx'
import { SharedContent, Transfer } from './handoff.tsx'
import { Admin } from './admin.tsx'
// Unsplash License · https://images.unsplash.com/photo-1518998053901-5348d3961a04
import gallery from './gallery.jpg'
import './community.css'

export { Handoff } from './handoff.tsx'

function Booking({ event, view, close }: { event: Activity; view: ViewProps; close: () => void }) {
  const [cancel, setCancel] = useState(false)
  const max = Math.min(4, event.remaining + event.seats)
  return <Modal title={cancel ? `取消 ${event.seats} 席预约？` : event.title} description={dateLabel(event.start) + ' · ' + event.location} close={close}>
    <SaveForm view={view} path={`/events/${encodeURIComponent(event.id)}/book`} done={close}
      value={form => ({ version: event.version, seats: cancel ? 0 : Number(form.get('quantity')) })}
      label={cancel ? '确认取消预约' : '确认预约'} success={cancel ? '预约已取消' : '已为你保留席位'}>
      {cancel ? <p>{event.title} · 取消后席位将重新开放。</p> : <>
        <p>{event.description}</p>
        <Quantity label={`预约人数（含自己，最多 ${max} 人）`} initial={event.seats || 1} max={max} min={1} />
        {event.seats > 0 && <Button className="cm-link" onClick={() => setCancel(true)}>取消这场预约</Button>}
      </>}
    </SaveForm>
  </Modal>
}

function EventItem({ event, select }: { event: Activity; select: () => void }) {
  const featured = event.id === 'gallery'
  const date = new Date(event.start)
  const action = event.seats ? `已约 ${event.seats} 席 · 修改` : event.remaining ? '预约席位' : '已满席'
  return <article className={featured ? 'cm-cover' : 'cm-event'}>
    {featured ? <img src={gallery} alt="日光映入陈列着摄影作品的展厅" width="1200" height="900" /> :
      <time className="cm-day" dateTime={date.toISOString()}>
        <span>{date.toLocaleDateString('zh-CN', { month: 'numeric', timeZone })}</span>
        {date.toLocaleDateString('en-US', { day: '2-digit', timeZone })}
      </time>}
    <div className="cm-event-body">
      <span className="cm-accent">{event.category} · 余 {event.remaining} 席</span>
      <h2>{event.title}</h2>
      <div className="cm-details">
        <span><CalendarDays size={15} aria-hidden="true" />{dateLabel(event.start)}</span>
        <span><MapPin size={15} aria-hidden="true" />{event.location}</span>
      </div>
      {featured && <p>{event.description}</p>}
      <Button className={featured ? 'cm-btn cm-primary' : 'cm-btn'} disabled={!event.seats && !event.remaining}
        aria-label={action + ' · ' + event.title} onClick={select}>{action}</Button>
    </div>
  </article>
}

function Services({ view }: { view: ViewProps }) {
  const { data, error } = usePage<ServicesPage>(view, '/api/community')
  const [booking, setBooking] = useState<Activity>()
  const [summary, setSummary] = useState<string>()
  if (!data || error) return <Loading error={error} retry={view.refresh} />
  const { member, entries, events, tickets } = data
  const advisor = member.advisor
  return <>
    <div className="cm-between cm-heading">
      <h1>社群服务</h1>
      {advisor && <Button className="cm-btn" onClick={() => chat(view, advisor.id)}>
        <MessageCircle size={16} aria-hidden="true" />联系{advisor.name}</Button>}
    </div>
    <Tabs defaultValue="events">
      <TabsList aria-label="社群服务">
        <TabsTab value="events">活动预约</TabsTab>
        <TabsTab value="benefits">会员权益</TabsTab>
        <TabsTab value="requests">我的服务</TabsTab>
      </TabsList>
      <TabsPanel value="events">
        {events.length === 0 && <p>近期暂无开放预约的活动。</p>}
        {events.map(event => <EventItem key={event.id} event={event} select={() => setBooking(event)} />)}
      </TabsPanel>
      <TabsPanel value="benefits">
        <h2>{member.groupName}</h2>
        <div className="cm-benefits">
          {entries.filter(item => item.kind === 'benefit').map(item => <article key={item.id} className="cm-card">
            <h3>{item.title}</h3><p>{item.body}</p>
            {advisor && <Button className="cm-link" aria-label={'咨询' + item.title} onClick={() => setSummary(`我想使用「${item.title}」，请帮我协调。`)}>
              向顾问咨询<ArrowUpRight size={15} aria-hidden="true" /></Button>}
          </article>)}
        </div>
        {entries.filter(item => item.kind === 'guide').map(item => <article className="cm-line" key={item.id}>
          <h3>{item.title}</h3><p>{item.body}</p></article>)}
        {!entries.length && <p>目前没有开放的会员权益或服务指引。</p>}
      </TabsPanel>
      <TabsPanel value="requests">
        <div className="cm-between">
          <h2>{advisor ? '专属顾问 · ' + advisor.name : '暂未分配专属顾问'}</h2>
          {advisor && <Button className="cm-btn cm-primary" onClick={() => setSummary('')}><Plus size={16} />提交需求</Button>}
        </div>
        {!tickets.length && <p className="cm-meta">提交后，可在这里查看顾问的处理进度。</p>}
        {tickets.map(ticket => <article className="cm-line" key={ticket.id}>
          <div className="cm-between"><span className="cm-accent">{ticket.status}</span>
            <span className="cm-meta">{dateLabel(ticket.createdAt)} · {ticket.advisor.name}</span></div>
          <SharedContent share={ticket} />
          <Button className="cm-link" onClick={() => view.openRoom(ticket.roomId)}>查看沟通记录<ArrowUpRight size={14} /></Button>
        </article>)}
      </TabsPanel>
    </Tabs>
    {booking && <Booking view={view} event={booking} close={() => setBooking(undefined)} />}
    {summary !== undefined && <Transfer view={view} advisor={advisor} initial={summary} close={() => setSummary(undefined)} />}
  </>
}

export default function CommunityView(props: ViewProps & { section: 'services' | 'admin' }) {
  if (!props.community || (props.section === 'admin' && props.user.role !== 'admin')) return null
  return <div className="cm-page cm-scope" key={props.user.id + ':' + props.section}>
    <div className="cm-wrap">{props.section === 'services' ? <Services view={props} /> : <Admin view={props} />}</div>
  </div>
}
