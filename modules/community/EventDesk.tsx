import { useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button, Input } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { AfterEvent } from './AfterEvent.tsx'
import { Choice, Loading, Modal, Quantity, SaveForm, usePage } from './controls.tsx'
import { dateLabel, number } from './labels.tsx'
import { timeZone, type EventBooking, type EventDeskData, type EventInfo } from './model.ts'

function Roster({ view, id }: { view: ViewProps; id: string }) {
  const path = '/admin/events/' + encodeURIComponent(id)
  const { data, error, retry } = usePage<EventDeskData>(view, '/api/community' + path)
  const [search, setSearch] = useState('')
  const [booking, setBooking] = useState<EventBooking>()
  const [showCode, setShowCode] = useState(false)
  const [report, setReport] = useState(false)
  if (!data || error) return <Loading error={error} retry={retry} />
  const query = search.trim().toLowerCase()
  const rows = data.bookings.filter(item => (item.name + ' ' + item.userId).toLowerCase().includes(query))
  const description = dateLabel(data.start) + ' · ' + data.location
  return <>
    <div className="cm-between cm-subheading">
      <div><h2>{data.title}</h2><p className="cm-meta">{description}</p></div>
      <div className="cm-row">
        <Button onClick={retry}>{t('刷新名单', 'Refresh roster')}</Button>
        <Button onClick={() => setShowCode(true)}>{t('活动二维码', 'Event QR code')}</Button>
        {data.started && <Button variant="primary" onClick={() => setReport(true)}>{t('会后报告', 'Event report')}</Button>}
      </div>
    </div>
    <dl className="cm-summary">
      <div><dt>{t('报名席位', 'Seats booked')}</dt><dd>{number(data.registrations)}</dd></div>
      <div><dt>{t('签到人数', 'People checked in')}</dt><dd>{data.checkedIn === null ? t('未记录', 'Unrecorded') : number(data.checkedIn)}</dd></div>
      <div><dt>{t('核销账号', 'Accounts verified')}</dt><dd>{number(data.checkedAccounts)}</dd></div>
    </dl>
    {data.checkedIn !== null && data.checkedIn > data.verifiedPeople && <p className="cm-warning">{t(
      '签到总数包含历史汇总。已按账号核销 ' + number(data.verifiedPeople) + ' 人，按较高值统计。',
      'The headcount includes historical totals. ' + number(data.verifiedPeople) + ' verified by account. The higher count is used.',
    )}</p>}
    {data.bookings.length > 0 && <Input type="search" className="cm-account-search" value={search} onValueChange={setSearch}
      aria-label={t('查找报名会员', 'Find a booking')} placeholder={t('姓名或会员账号', 'Name or account ID')} />}
    {!rows.length && <p className="cm-meta">{t('没有匹配的会员预约。', 'No matching member bookings.')}</p>}
    {rows.map(item => <div className="cm-line cm-between" key={item.userId}>
      <div><h3>{item.name}</h3><p className="cm-meta">{item.userId} · {t('已约 ' + number(item.seats) + ' 席', number(item.seats) + ' booked')}</p></div>
      {item.attendees > 0 ? <span className="cm-accent">{t('已签到 ' + number(item.attendees) + ' 人', number(item.attendees) + ' checked in')}</span> :
        <Button aria-label={t('核销签到 · ', 'Check in · ') + item.name + ' · ' + item.userId} onClick={() => setBooking(item)}>
          {t('核销签到', 'Check in')}
        </Button>}
    </div>)}
    {booking && <SaveForm title={t('核对到场信息', 'Review check-in')} description={data.title + ' · ' + description}
      view={view} path={path + '/checkin'} done={() => setBooking(undefined)}
      value={form => ({ userId: booking.userId, bookingVersion: booking.version, attendees: Number(form.get('quantity')), confirmed: true })}
      label={t('确认签到', 'Confirm check-in')} success={t('签到成功', 'Checked in')}>
      <h3>{booking.name} · {booking.userId}</h3>
      <p>{t('已约 ' + number(booking.seats) + ' 席。签到后锁定预约，同行席位共用一个投票资格。',
        number(booking.seats) + ' seats booked. Check-in locks the booking. The party shares one vote.')}</p>
      <Quantity label={t('实际到场人数（含本人）', 'People present including the member')} initial={1} min={1} max={booking.seats} />
    </SaveForm>}
    {showCode && <Modal title={data.title} description={description} close={() => setShowCode(false)}>
      <QRCodeSVG className="cm-event-qr" title={t('活动二维码', 'Event QR code')} value={data.link} size={320} marginSize={4} />
      <p>{t('扫码后用报名账号登录，向现场管理员出示活动页签到。',
        'Scan, sign in with the booking account and show the event page to staff to check in.')}</p>
      <a className="cm-link" href={data.link}>{data.link}</a>
    </Modal>}
    {report && <AfterEvent view={view} path={path} close={() => setReport(false)} />}
  </>
}

export function EventDesk({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<EventInfo[]>(view, '/api/community/admin/events')
  const [id, setId] = useState('')
  if (!data || error) return <Loading error={error} retry={retry} />
  if (!data.length) return <p className="cm-meta">{t('请先在内容配置中发布活动。', 'Publish an event in Content first.')}</p>
  const format = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short', timeZone })
  return <>
    <Choice name="event" label={t('选择活动', 'Select event')} value={id} change={setId}
      options={data.map(event => [event.id, event.title + ' · ' + format.format(event.start)])} />
    {id && <Roster view={view} key={id} id={id} />}
  </>
}
