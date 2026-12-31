import { useState } from 'react'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { clientProduct } from '../../products/client'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Loading, Modal, SaveForm, TextField, usePage } from './controls.tsx'
import { errorMessage, number, percentage } from './labels.tsx'
import type { EventReport } from './model.ts'

function reportText(report: EventReport) {
  const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'medium', timeZone: report.timeZone })
  const rate = !report.registrations ? t('不适用', 'N/A') : report.checkedIn === null ? t('数据不完整', 'Incomplete') :
    percentage(report.checkedIn / report.registrations)
  return [
    report.title + ' · ' + report.location,
    t('活动编号', 'Event ID') + ' · ' + report.id,
    t('开场', 'Started') + ' · ' + date.format(report.start) + ' · ' + report.timeZone,
    t('统计截至', 'As of') + ' · ' + date.format(report.generatedAt) + ' · ' + report.timeZone,
    '',
    t('报名席位（含同行，扣除取消）', 'Seats booked including guests, net of cancellations') + ' · ' + number(report.registrations),
    t('签到人数', 'People checked in') + ' · ' + (report.checkedIn === null ? t('未记录', 'Unrecorded') : number(report.checkedIn)),
    t('按账号核销人数', 'People verified by account') + ' · ' + number(report.verifiedPeople),
    t('核销账号', 'Accounts verified') + ' · ' + number(report.checkedAccounts),
    t('到场率（签到人数 ÷ 报名席位）', 'Attendance (people checked in ÷ seats booked)') + ' · ' + rate,
    t('签到人数取登记总数与按账号核销人数的较高值。', 'Headcount uses the higher of recorded and account-verified attendance.'),
    '',
    report.voters === null ? t('暂无可见的已结束投票。', 'No completed polls visible.') :
      t('投票人数（跨投票按账号去重）', 'Unique voters across polls') + ' · ' + number(report.voters),
    ...report.polls.flatMap(poll => [
      '', poll.question + ' · ' + poll.id,
      t('结束', 'Ended') + ' · ' + date.format(poll.endedAt) + ' · ' + t('投票人数', 'Voters') + ' ' + number(poll.voters),
      ...poll.options.map(option => option.label + ' · ' + t(number(option.votes) + ' 票', number(option.votes) + ' votes')),
    ]),
    '', t('来源 · 活动预约、现场签到及当前可见的已结束群投票。',
      'Sources · Event bookings, check-ins and visible, completed group polls.'),
  ].join('\n')
}

function followUp(report: EventReport) {
  const lines = [t('「' + report.title + '」会后跟进', 'Follow-up for “' + report.title + '”')]
  if (report.checkedIn === null || report.checkedIn > report.verifiedPeople) {
    lines.push(t('请现场负责人核对签到表，补齐到场记录。', 'Ask the host to reconcile the check-in sheet and missing records.'))
  }
  if (report.checkedAccounts) lines.push(t('请顾问向 ' + number(report.checkedAccounts) + ' 个已签到账号征集反馈。',
    'Ask advisors to collect feedback from ' + number(report.checkedAccounts) + ' checked-in accounts.'))
  for (const poll of report.polls) {
    if (!poll.voters) continue
    const highest = Math.max(...poll.options.map(item => item.votes))
    const picks = poll.options.filter(item => item.votes === highest).map(item => item.label).join(t('、', ', '))
    const action = t('围绕「' + poll.question + '」评估「' + picks + '」（最高 ' + number(highest) + ' 票），核实资源与档期。',
      'For “' + poll.question + '”, check availability and timing for “' + picks + '” (top count ' + number(highest) + ').')
    if (lines.join('\n').length + action.length > 3800) {
      lines.push(t('请参照报告逐项核对其余投票。', 'Review the remaining polls in the report.'))
      break
    }
    lines.push(action)
  }
  lines.push(t('由运营负责人汇总反馈，确定下次活动安排。', 'Have operations review feedback and plan the next event.'))
  return lines.join('\n')
}

export function AfterEvent({ view, path, close }: { view: ViewProps; path: string; close: () => void }) {
  const endpoint = '/api/community' + path + '/report'
  const { data, error, retry } = usePage<EventReport>(view, endpoint)
  const [draft, setDraft] = useState<{ revision: string; plan: string }>()
  const title = t('会后报告', 'Event report')
  if (!data || error) return <Modal title={title} close={close}><Loading error={error} retry={retry} /></Modal>
  if (draft && draft.revision === data.revision && !data.plan) {
    return <SaveForm title={t('跟进计划草稿', 'Follow-up draft')} view={view} path={path + '/followup'} done={close}
      description={t('确认后存入本人的会后报告，仅供内部跟进。', 'Confirmation saves this plan to your report for internal follow-up.')}
      label={t('确认保存计划', 'Confirm and save plan')}
      success={t('跟进计划已保存', 'Follow-up plan saved')}
      value={form => ({ revision: draft.revision, plan: form.get('plan'), confirmed: true })}>
      <TextField label={t('跟进内容', 'Follow-up steps')} name="plan" initial={draft.plan} max={4000} rows={9} multiline />
    </SaveForm>
  }
  async function runAction(action: 'download' | 'draft') {
    try {
      const latest = await view.api<EventReport>(endpoint)
      if (latest.revision !== data?.revision || latest.plan !== data.plan) {
        retry()
        view.toast(t('报告已更新，请重新核对。', 'The report changed. Review it again.'))
        return
      }
      if (action === 'draft') {
        setDraft({ revision: latest.revision, plan: followUp(latest) })
        return
      }
      const blob = new Blob(['\uFEFF', reportText(latest)], { type: 'text/plain;charset=utf-8' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = clientProduct.name + '-' + latest.id + '.txt'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    } catch (error) {
      view.toast(errorMessage(error))
      retry()
    }
  }
  return <Modal title={title} close={close}>
    <div className="cm-row">
      <Button variant="primary" onClick={() => runAction('download')}>{t('下载报告', 'Download report')}</Button>
      {!data.plan && <Button onClick={() => runAction('draft')}>
        {t('生成跟进草稿', 'Draft follow-up')}
      </Button>}
    </div>
    {draft && draft.revision !== data.revision && <p className="cm-warning">{t('报告已更新，请重新核对。', 'The report changed. Review it again.')}</p>}
    <p>{reportText(data)}</p>
    {data.plan && <><h3>{t('已确认的跟进计划', 'Confirmed follow-up')}</h3><p>{data.plan}</p></>}
  </Modal>
}
