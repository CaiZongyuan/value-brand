import { useEffect, useState } from 'react'
import {
  appointmentChoices, appointmentPath, appointmentToolName, prepareAppointment,
  type AppointmentCommand, type AppointmentPage, type AppointmentReceipt, type AppointmentSource,
} from '../../packages/contracts/appointment.ts'
import type { DeviceCall, DeviceJob, DeviceOutcome } from '../../packages/contracts/device.ts'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import { Modal, usePage } from './controls.tsx'
import { errorMessage } from './labels.tsx'
import { timeZone } from './model.ts'
import './community.css'

export function appointmentTime(start: number) {
  return new Date(start).toLocaleString(getLocale(), { dateStyle: 'long', timeStyle: 'short', timeZone }) + ' (UTC+8)'
}

type Props = {
  view: ViewProps
  command: AppointmentCommand
  choices: AppointmentCommand[]
  job?: DeviceJob
  call?: DeviceCall
  close: (receipt?: AppointmentReceipt) => void
}

export function AppointmentReview({ view, command, choices, job, call, close }: Props) {
  const [commit, setCommit] = useState<() => Promise<AppointmentReceipt>>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const applying = command.action === 'apply'
  const label = applying ? t('确认申请', 'Submit request') : t('确认批准', 'Confirm approval')
  const participant = (applying ? t('教练 · ', 'Coach · ') : t('会员 · ', 'Member · ')) + command.counterpart
  const time = appointmentTime(command.start)
  const { api } = view
  const current = choices.some(item => JSON.stringify(item) === JSON.stringify(command))

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const source: AppointmentSource = job && call
      ? { kind: 'assistant', runId: job.runId, callId: call.id } : { kind: 'button' }
    prepareAppointment(api, source, command, signal).then(submit => {
      if (signal.aborted) return
      setCommit(() => async () => {
        if (job) {
          await api('/api/device-runs/' + encodeURIComponent(job.runId) + '/ping', {
            ...jsonPost({ deviceId: job.deviceId, lease: job.lease }), signal,
          })
          if (document.hidden) throw new Error(t('本次设备访问已取消。', 'Device access was cancelled.'))
        }
        return submit()
      })
    }).catch(error => {
      if (!signal.aborted) setError(errorMessage(error))
    })
    return () => controller.abort()
  }, [api, command, job, call])

  async function confirm() {
    if (pending || !commit || !current) return
    setPending(true)
    try {
      const receipt = await commit()
      close(receipt)
      view.refresh()
    } catch (reason) {
      setError(errorMessage(reason))
      setPending(false)
      if (reason instanceof Error && 'status' in reason && [401, 403, 404, 409].includes(Number(reason.status))) {
        setCommit(undefined)
        view.refresh()
      }
    }
  }

  if (!current && !pending) return <Modal title={t('预约已变更', 'Appointment changed')} close={() => close()}
    actions={<Button onClick={() => close()}>{t('关闭', 'Close')}</Button>}>
    <p role="alert">{t('时段或授权已变更，请重新核对。', 'The slot or access has changed. Review it again.')}</p>
  </Modal>

  return <Modal title={applying ? t('核对预约申请', 'Review request') : t('核对预约审批', 'Review approval')}
    close={() => close()} busy={pending} actions={<>
      <Button variant="ghost" disabled={pending} onClick={() => close()}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" onClick={confirm} disabled={!commit || pending}
        data-agent-confirm={[label, participant, time].join(' · ')}>{label}</Button>
    </>}>
    {job && <p data-agent-hidden>{t('助手请求 · ', 'Assistant request · ')}{job.prompt}</p>}
    <h3>{participant}</h3>
    <p>{time} · v{command.contentVersion}</p>
    <p className="cm-meta">{applying
      ? t('教练将收到你的姓名和预约时间，批准后预约生效。', 'Your coach receives your name and time. The session is booked after approval.')
      : t('批准后将为此会员保留时段，并通知其他申请人已满。', 'Reserve this slot for the member and notify other applicants that it is full.')}</p>
    {job && <p>{t('助手将收到预约时间和状态。', 'Your assistant will receive the time and status.')}</p>}
    {error && <p role="alert">{error}</p>}
  </Modal>
}

type DeviceProps = { view: ViewProps; job: DeviceJob; call: DeviceCall; resolve: (outcome: DeviceOutcome) => void }

export default function AppointmentApproval({ view, job, call, resolve }: DeviceProps) {
  useLocale()
  const { data, error } = usePage<AppointmentPage>(view, appointmentPath)
  const [selected, select] = useState<AppointmentCommand>()
  const choices = data && !error && !call.completed && call.name === appointmentToolName && view.community
    ? appointmentChoices(data, view.user.id, call.args) : []
  function close(receipt?: AppointmentReceipt) {
    if (receipt) resolve({ text: JSON.stringify({ status: receipt.status, start: receipt.start }) })
    else resolve({ error: true, text: t('预约操作已取消。', 'Appointment action cancelled.') })
  }
  useEffect(() => {
    function cancel() { resolve({ error: true, text: t('预约操作已取消。', 'Appointment action cancelled.') }) }
    const check = () => { if (document.hidden) cancel() }
    check()
    document.addEventListener('visibilitychange', check)
    document.addEventListener('pause', cancel)
    window.addEventListener('pagehide', cancel)
    return () => {
      document.removeEventListener('visibilitychange', check)
      document.removeEventListener('pause', cancel)
      window.removeEventListener('pagehide', cancel)
    }
  }, [resolve])
  if (selected) return <AppointmentReview view={view} command={selected} choices={choices} job={job} call={call} close={close} />
  return <Modal title={t('助手请求办理教练预约', 'Coaching request from your assistant')} close={() => close()}
    actions={<Button onClick={() => close()}>{t('拒绝', 'Decline')}</Button>}>
    <p data-agent-hidden>{job.prompt}</p>
    {!data && !error ? <p role="status">{t('正在读取预约…', 'Loading appointments…')}</p> :
      !choices.length && <p role="alert">{t('当前没有可办理的预约。', 'No eligible appointment is available.')}</p>}
    {choices.map(item => <Button key={item.appointmentId ?? item.grantId} onClick={() => select(item)}>
      {item.action === 'apply' ? t('申请 · ', 'Request · ') : t('审批 · ', 'Review · ')}
      {item.counterpart} · {appointmentTime(item.start)}
    </Button>)}
  </Modal>
}
