import { useState } from 'react'
import {
  appointmentAdminPath, appointmentPath, type AppointmentAdmin, type AppointmentCommand,
  type AppointmentPage, type AppointmentRecord,
} from '../../packages/contracts/appointment.ts'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { AppointmentReview, appointmentTime } from './AppointmentApproval.tsx'
import { Choice, Loading, SaveForm, TextField, usePage } from './controls.tsx'

function Assignment({ view, data, done }: { view: ViewProps; data: AppointmentAdmin; done: () => void }) {
  const [memberId, setMember] = useState('')
  const [coachId, setCoach] = useState('')
  const member = data.members.find(item => item.id === memberId)
  const current = data.people.find(item => item.id === member?.coachId)
  const revoke = coachId === 'revoke'
  const coaches = data.people.filter(item => item.id !== memberId)
  const options = coaches.map<[string, string]>(item => [item.id, item.name])
  if (member?.coachId) options.push(['revoke', t('撤销教练授权', 'Revoke coaching access')])
  return <SaveForm view={view} done={done} path="/admin/appointments" title={t('分配教练', 'Assign coach')}
    label={revoke ? t('确认撤销', 'Confirm revocation') : t('确认分配', 'Confirm assignment')} danger={revoke}
    disabled={!member || !coachId || member.coachId === coachId} success={t('教练授权已更新', 'Coach access updated')}
    value={() => ({ action: 'assign', memberId, coachId: revoke ? null : coachId, version: member?.version })}>
    <Choice label={t('会员', 'Member')} name="member" options={data.members.map(item => [item.id, item.name])}
      change={id => { setMember(id); setCoach('') }} />
    {member && <Choice key={memberId} label={t('教练', 'Coach')} name="coach" options={options} change={setCoach} />}
    {current && <p>{t('现任教练 · ', 'Current coach · ')}{current.name}</p>}
    {member?.coachId && <p className="cm-meta">{t('撤销或更换后，原教练将失去查看权限，待审批申请一并撤回。',
      'Changing or removing a coach ends their access and withdraws pending requests.')}</p>}
  </SaveForm>
}

function Settings({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<AppointmentAdmin>(view, appointmentAdminPath)
  const [edit, setEdit] = useState<{ action: 'publish' | 'disable' | 'assign'; snapshot: AppointmentAdmin }>()
  if (!data || error) return <Loading error={error} retry={retry} />
  const done = () => setEdit(undefined)
  const parse = (value: string) => Date.parse(value + ':00+08:00')
  return <section className="cm-stack">
    <div className="cm-between">
      <h2>{t('预约插件设置', 'Appointment settings')}</h2>
      <div className="cm-row">
        <Button disabled={!data.members.length} onClick={() => setEdit({ action: 'assign', snapshot: data })}>
          {t('分配教练', 'Assign coach')}</Button>
        {data.enabled && <Button variant="ghost" onClick={() => setEdit({ action: 'disable', snapshot: data })}>
          {t('停用插件', 'Disable plugin')}</Button>}
        <Button variant="primary" onClick={() => setEdit({ action: 'publish', snapshot: data })}>
          {t('发布时段', 'Publish slot')}</Button>
      </div>
    </div>
    {edit?.action === 'assign' && <Assignment view={view} data={edit.snapshot} done={done} />}
    {edit?.action === 'publish' && <SaveForm view={view} done={done} path="/admin/appointments"
      title={t('发布一对一教练时段', 'Publish a one-on-one slot')} label={t('确认发布', 'Confirm publication')}
      success={t('预约时段已发布', 'Slot published')}
      value={form => ({ action: 'publish', contentVersion: edit.snapshot.contentVersion, start: parse(String(form.get('start'))) })}>
      <TextField name="start" type="datetime-local" label={t('开始时间（北京时间）', 'Start time (Beijing)')}
        validate={value => value && !(parse(value) > Date.now()) ? t('请选择未来时间。', 'Choose a future start time.') : ''} />
      <p className="cm-meta">{t('每位教练可批准一位会员。发布后替换当前开放时段，保留已有申请和预约。',
        'Each coach can accept one member. This replaces the open slot and keeps existing requests and bookings.')}</p>
    </SaveForm>}
    {edit?.action === 'disable' && <SaveForm view={view} done={done} path="/admin/appointments" danger
      title={t('停用教练预约？', 'Disable coaching appointments?')} label={t('确认停用', 'Confirm disable')}
      success={t('预约插件已停用', 'Appointments disabled')}
      value={() => ({ action: 'disable', contentVersion: edit.snapshot.contentVersion })}>
      <p>{t('暂停申请和审批，重新发布时可接续已有记录。', 'Pause requests and approvals. Republish to resume with the same records.')}</p>
    </SaveForm>}
  </section>
}

function status(record: AppointmentRecord) {
  if (record.status === 'pending' && record.start <= Date.now()) return t('已过期', 'Expired')
  return {
    pending: t('待教练批准', 'Pending approval'), approved: t('已预约', 'Booked'),
    revoked: t('已撤回', 'Withdrawn'), full: t('时段已满', 'Slot taken'),
  }[record.status]
}

export default function Appointments({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<AppointmentPage>(view, appointmentPath)
  const [selected, select] = useState<AppointmentCommand>()
  if (!data || error) return <Loading error={error} retry={retry} />
  const apply = data.actions.find(item => item.action === 'apply')
  const actions = new Map(data.actions.map(item => [item.appointmentId, item]))
  return <div className="cm-stack">
    {data.enabled && data.start !== null && <article className="cm-card">
      <div className="cm-between">
        <div>
          <span className="cm-accent">{t('一对一教练预约', 'One-on-one coaching')} · v{data.contentVersion}</span>
          <h2>{appointmentTime(data.start)}</h2>
          {data.coach && <p>{t('教练 · ', 'Coach · ')}{data.coach}</p>}
        </div>
        {apply && <Button variant="primary" onClick={() => select(apply)}>{t('申请预约', 'Request appointment')}</Button>}
      </div>
      {data.start <= Date.now() ? <p>{t('该时段已结束。', 'This slot has closed.')}</p> :
        data.coach && !apply && !data.records.some(item => item.role === 'member' && item.start === data.start) &&
          <p>{t('教练的时段已满。', 'Your coach is fully booked.')}</p>}
    </article>}
    {!data.enabled && <p className="cm-meta">{t('预约插件已停用。发布时段后即可开放预约。', 'Appointments are disabled. Publish a slot to open bookings.')}</p>}
    {data.enabled && data.start === null && <p className="cm-meta">{t('暂未分配教练。', 'No coach assigned.')}</p>}
    {view.user.role === 'admin' && <Settings view={view} />}
    {data.enabled && <section>
      <h2>{t('预约记录', 'Appointments')}</h2>
      {!data.records.length && <p className="cm-meta">{t('暂无预约记录。', 'No appointments yet.')}</p>}
      {data.records.map(record => {
        const approve = actions.get(record.id)
        return <article className="cm-line cm-between" key={record.id}>
          <div>
            <h3>{record.role === 'member' ? t('教练 · ', 'Coach · ') : t('会员 · ', 'Member · ')}{record.counterpart}</h3>
            <p className="cm-meta">{appointmentTime(record.start)} · {status(record)}</p>
          </div>
          {approve && <Button variant="primary" aria-label={t('审批预约 · ', 'Review appointment · ') +
            record.counterpart + ' · ' + appointmentTime(record.start)} onClick={() => select(approve)}>
            {t('审批预约', 'Review appointment')}</Button>}
        </article>
      })}
    </section>}
    {selected && <AppointmentReview view={view} command={selected} choices={data.actions} close={receipt => {
        select(undefined)
        if (receipt) view.toast(receipt.status === 'pending' ? t('已提交申请', 'Request submitted') : t('预约已批准', 'Appointment approved'))
      }} />}
  </div>
}
