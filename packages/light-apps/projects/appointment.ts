import { appointmentChoices, appointmentPath, prepareAppointment, type AppointmentPage } from '../../contracts/appointment.ts'
import { getLocale, t } from '../../ui/i18n.ts'
import type { WidgetHost } from '../widgets/types.ts'
import type { ProjectVersion } from './contract.ts'
import type { Approve } from './runner.ts'

export async function invokeAppointment(host: WidgetHost, id: string, version: ProjectVersion, input: unknown,
  approve: Approve, valid: () => Promise<void>, signal: AbortSignal) {
  const unavailable = () => new Error(t('无法办理，请在社群服务中核对预约。', 'Review your appointment in Community services.'))
  if (!host.communityAppointments || !host.userId || !host.api || !host.server) throw unavailable()
  await valid()
  const page = await host.api<AppointmentPage>(appointmentPath, { signal, cache: 'no-store' })
  const choices = appointmentChoices(page, host.userId, input)
  if (choices.length !== 1) throw unavailable()
  const command = choices[0]
  const source = { kind: 'project', projectId: id, version: version.number } as const
  const commit = await prepareAppointment(host.api, source, command, signal)
  await valid()
  const applying = command.action === 'apply'
  const time = new Date(command.start).toLocaleString(getLocale(), { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Shanghai' })
  await approve({
    title: applying ? t('向教练申请预约？', 'Request a coaching session?') : t('批准会员预约？', 'Approve this appointment?'),
    detail: version.project.title + ' · v' + version.number + ' → ' + host.server +
      t('。将预约时间和办理状态返回此应用。', '. Return the session time and status to this app.'),
    content: (applying ? t('教练 · ', 'Coach · ') : t('会员 · ', 'Member · ')) + command.counterpart +
      '\n' + time + ' (UTC+8) · v' + command.contentVersion,
  }, signal)
  await valid()
  const { start, status } = await commit()
  await valid()
  return { start, status }
}
