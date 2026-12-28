import { useState } from 'react'
import { Meter, MeterIndicator, MeterTrack, MeterValue } from '@ui-sdk/react/meter'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button, Input } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { ArrowUpRight } from '../../packages/ui/icons'
import { chat, Quantity, SaveForm } from './controls.tsx'
import { dayLabel, number, percentage } from './labels.tsx'
import type { Evidence, Report } from './model.ts'

function Categories({ report, view }: { report: Report; view: ViewProps }) {
  const lowest = report.categories.find(row => report.lowest.includes(row.category))
  const registrations = t('报名', 'Registered')
  const attendance = t('有效签到', 'Checked in')
  const rate = t('到场率', 'Attendance')
  const quality = { '数据不完整': t('数据不完整', 'Incomplete data'), '不适用': t('不适用', 'N/A'), '完整': t('完整', 'Complete') }
  return <>
    <table className="cm-report" aria-label={t('各类活动报名与签到', 'Registrations and attendance by category')}>
      <thead><tr><th>{t('活动类别', 'Category')}</th><th>{registrations}</th><th>{attendance}</th><th>{rate}</th></tr></thead>
      <tbody>{report.categories.map(item => <tr key={item.category}>
        <th scope="row">{item.category}</th>
        <td data-label={registrations}>{number(item.registrations)}</td>
        <td data-label={attendance}>{item.checkedIn === null ? t('缺失', 'Missing') : number(item.checkedIn)}</td>
        <td data-label={rate} className={report.lowest.includes(item.category) ? 'cm-accent' : undefined}>
          {item.rate === null ? quality[item.quality] :
            <Meter value={item.rate} max={1} format={percentage} className="cm-rate" aria-label={item.category + ' · ' + rate}>
              <MeterTrack className="cm-bar"><MeterIndicator /></MeterTrack><MeterValue />
            </Meter>}
        </td>
      </tr>)}</tbody>
    </table>
    <div className="cm-between">
      <strong>{lowest && lowest.rate !== null ? t('到场率最低 · ', 'Lowest attendance · ') +
        report.lowest.join(t('、', ', ')) + ' ' + percentage(lowest.rate) : t('本月没有可比较的类别', 'No comparable categories this month')}</strong>
      <Button variant="plain" className="cm-link" data-agent-confirm={t('向运营助手发送本月分析请求', 'Send this month’s report query to the operations assistant')}
        onClick={() => chat(view, undefined, t(
          '请查询 ' + report.month + ' 的活动报表，哪类活动到场率最低？请列出数据来源与计算依据。',
          'Which category had the lowest attendance rate in ' + report.month + '? Include sources and calculations.',
        ))}>
        {t('请运营助手分析', 'Ask for analysis')}<ArrowUpRight size={16} aria-hidden="true" />
      </Button>
    </div>
  </>
}

function Methodology({ report }: { report: Report }) {
  const period = report.period.split(' 至 ').map(dayLabel).join(t(' 至 ', ' – '))
  const definition = report.definition === '按开场时间统计已开场活动。到场率 = 有效签到人数 ÷ 报名人数。报名含同行席位，扣除取消。零报名及缺签到的类别不参与排名。'
    ? t(report.definition, 'Includes events that have started, grouped by start date. Attendance is valid check-ins divided by registrations. Registrations include guests and exclude cancellations. Categories with no registrations or missing check-ins are excluded from rankings.')
    : report.definition
  const source = report.source === 'Vivian 社群 · 活动登记簿、预约席位与现场签到表（含演示数据）'
    ? t(report.source, 'Vivian community · Event register, seat reservations and check-in sheets (includes demo data)') : report.source
  return <div className="cm-footnote">
    <p>{period} · {report.timeZone}</p>
    <p>{definition}</p><p>{t('来源 · ', 'Source · ')}{source}</p>
  </div>
}

function registrations(count: number) {
  return t('报名 ' + number(count) + ' 人', number(count) + ' registered')
}

export function Analysis({ view, report, month, setMonth, failed }: {
  view: ViewProps; report: Report; month: string; setMonth: (month: string) => void; failed: boolean
}) {
  const [record, setRecord] = useState<Evidence>()
  const heading = <div className="cm-between">
    <h2>{t('活动到场率', 'Event attendance')}</h2>
    <Input type="month" lang={getLocale()} className="cm-month" aria-label={t('统计月份', 'Report month')}
      value={month || report.month} onValueChange={value => { if (/^\d{4}-\d{2}$/.test(value)) setMonth(value) }} />
  </div>
  if (month && month !== report.month) return <>
    {heading}
    {!failed && <p className="cm-meta" role="status">{t('正在读取报表…', 'Loading report…')}</p>}
  </>
  return <>
    {heading}
    <dl className="cm-summary">
      <div><dt>{t('活动场次', 'Events')}</dt><dd>{number(report.eventCount)}</dd></div>
      <div><dt>{t('报名总人数', 'Registered')}</dt><dd>{number(report.registrations)}</dd></div>
      <div><dt>{t('已知签到人数', 'Verified check-ins')}</dt><dd>{number(report.knownCheckIns)}</dd></div>
    </dl>
    {report.missingEvents > 0 && <p className="cm-warning">{t(
      number(report.missingEvents) + ' 场缺少签到记录，签到总数仅含已核对人数。',
      'Events missing check-ins · ' + number(report.missingEvents) + '. Totals include verified check-ins only.',
    )}</p>}
    {report.eventCount > 0 ? <Categories report={report} view={view} /> :
      <p className="cm-meta">{t('这个月还没有已开场的活动。', 'No events have started this month.')}</p>}
    <Methodology report={report} />
    {report.records.length > 0 && <h3>{t('场次明细', 'Event details')}</h3>}
    {report.records.map(item => <div className="cm-line cm-between" key={item.id}>
      <div><p>{item.title} · {item.category}</p>
        <span className="cm-meta">{dayLabel(item.date)} · {registrations(item.registrations)} · {item.checkedIn === null ?
          t('签到缺失', 'Missing check-ins') : t('签到 ' + number(item.checkedIn) + ' 人', number(item.checkedIn) + ' checked in')}</span>
      </div>
      {item.registrations > 0 && <Button aria-label={t('核对签到 · ', 'Verify check-ins · ') + item.title} onClick={() => setRecord(item)}>
        {t('核对签到', 'Verify check-ins')}
      </Button>}
    </div>)}
    {record && <SaveForm title={record.title + t(' · 核对签到', ' · Verify check-ins')}
      description={dayLabel(record.date) + ' · ' + registrations(record.registrations)}
      view={view} path={'/admin/events/' + encodeURIComponent(record.id) + '/attendance'} done={() => setRecord(undefined)}
      value={form => ({ checkedIn: Number(form.get('quantity')), version: record.version })}
      success={t('签到记录已更新', 'Check-ins updated')} label={t('保存签到人数', 'Save check-ins')}>
      <Quantity label={t('有效签到人数', 'Valid check-ins')} initial={record.checkedIn} max={record.registrations} />
    </SaveForm>}
  </>
}
