import { useState, type ReactNode } from 'react'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { RefreshCw } from '../../packages/ui/icons'
import { Loading, usePage } from './controls.tsx'
import { number, percentage, statusLabel } from './labels.tsx'
import type { ReportWindow, RequestSummary, Ticket, UsageTrends } from './model.ts'

function WindowPicker({ days, change, label, all }: { days: string; change: (days: string) => void; label: string; all?: boolean }) {
  return <SegmentedControl className="cm-window" aria-label={label}
    value={days} onValueChange={value => { if (value) change(value) }}>
    {all && <SegmentedControlItem value="all">{t('全部', 'All')}</SegmentedControlItem>}
    {['7', '30', '90'].map(value => <SegmentedControlItem key={value} value={value}>
      {t(value + ' 天', value + ' days')}
    </SegmentedControlItem>)}
  </SegmentedControl>
}

function windowLabel(range: ReportWindow) {
  const { timeZone } = range
  const start = range.days ? new Date(range.from).toLocaleDateString(getLocale(), { timeZone }) : t('全部记录', 'All records')
  const end = new Date(range.until).toLocaleString(getLocale(), { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  return start + t(' 至 ', ' through ') + end + ' · ' + timeZone
}

function duration(ms: number) {
  if (ms < 60000) return t('不足 1 分钟', 'Under 1 min')
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return number(minutes) + t(' 分钟', ' min')
  return number(Math.floor(minutes / 60)) + t(' 小时 ', ' h ') + number(minutes % 60) + t(' 分钟', ' min')
}

function Bar({ value, max }: { value: number; max: number }) {
  return <span className="cm-bar" aria-hidden="true"><span style={{ width: (max ? 100 * value / max : 0) + '%' }} /></span>
}

export function Requests({ view, tickets, children }: {
  view: ViewProps; tickets: Ticket[]; children: (filtered: Ticket[]) => ReactNode
}) {
  const [days, setDays] = useState('all')
  const [status, setStatus] = useState<Ticket['status']>()
  const { data, error, retry } = usePage<RequestSummary>(view, '/api/community/admin/requests/summary?days=' + days)
  const summary = data && data.days === (days === 'all' ? 0 : Number(days)) ? data : undefined
  const filtered = tickets.filter(item => (!status || status === item.status) && (!summary?.days ||
    (item.createdAt >= summary.from && item.createdAt <= summary.until)))
  return <>
    <div className="cm-between">
      <h2>{t('分配给我的请求', 'Requests assigned to me')}</h2>
      <WindowPicker label={t('请求统计时段', 'Request period')} all days={days} change={value => {
        setStatus(undefined)
        setDays(value)
      }} />
    </div>
    {(!summary || error) && <Loading error={error} retry={retry} />}
    {summary && <>
      <p className="cm-meta">{windowLabel(summary)}</p>
      {summary.total > 0 && <>
        <div className="cm-distribution">
          {(['待接手', '跟进中', '已办结'] as const).map(state => {
            const count = summary.counts[state]
            const label = statusLabel(state)
            const value = number(count) + ' · ' + percentage(count / summary.total)
            return <Button key={state} variant="plain" aria-pressed={status === state}
              aria-label={t('筛选请求 · ', 'Filter requests · ') + label} aria-description={value}
              onClick={() => setStatus(status === state ? undefined : state)}>
              <span>{label}</span><Bar value={count} max={summary.total} />
              <strong>{value}</strong>
            </Button>
          })}
        </div>
        <div className="cm-between">
          <p>{t('平均首响', 'Mean first reply')} · {summary.meanReplyMs === null ? t('暂无记录', 'No data') : duration(summary.meanReplyMs)}</p>
          {summary.oldestPending !== null && <p className="cm-warning">{t('最长待接手时间', 'Longest wait for pickup')} · {duration(summary.until - summary.oldestPending)}</p>}
        </div>
        <p className="cm-footnote">{t(
          '来源 · 服务工单，按创建时间统计当前状态。首响取工单内首次成功回复，已记录 ' + number(summary.replied) + ' / ' + number(summary.total) + ' 件。',
          'Source · Assigned requests by creation date and current status. First successful in-ticket reply recorded for ' + number(summary.replied) + ' of ' + number(summary.total) + ' requests.',
        )}</p>
      </>}
    </>}
    {status && <Button className="cm-link" variant="plain" onClick={() => setStatus(undefined)}>{t('查看全部状态', 'Show all statuses')}</Button>}
    {(summary || days === 'all') && (filtered.length || (!status && days === 'all') ? children(filtered) :
      <p role="status" className="cm-meta">{t('筛选范围内暂无请求。', 'No matching requests.')}</p>)}
  </>
}

function Trends({ data }: { data: UsageTrends }) {
  const date = new Intl.DateTimeFormat(getLocale(), { timeZone: data.timeZone, month: 'numeric', day: 'numeric' })
  const maxRuns = Math.max(...data.periods.map(period => period.runs))
  const maxTokens = Math.max(...data.periods.map(period => period.tokens ?? 0))
  const maxSpend = Math.max(...data.periods.map(period => period.cost ?? 0))
  const currency = new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
  const spend = t('已知费用', 'Known spend')
  const runs = t('运行次数', 'Runs')
  const tokens = t('已知 Token', 'Known tokens')
  return <table className="cm-report cm-trends" aria-label={t('费用与用量趋势', 'Spend and usage trends')}>
    <thead><tr><th>{t('结束日期', 'Ended')}</th><th>{spend}</th><th>{runs}</th><th>{tokens}</th></tr></thead>
    <tbody>{data.periods.map(period => <tr key={period.start}>
      <th scope="row">{date.formatRange(period.start, period.end)}</th>
      <td data-label={spend}>
        {period.cost != null && <Bar value={period.cost} max={maxSpend} />}
        {!period.runs ? '—' : period.cost == null ? t('待核对', 'Unverified') : currency.format(period.cost)}
        {period.priced < period.runs && <small className="cm-warning">{t('缺 ', 'Missing ')}{number(period.runs - period.priced)}{t(' 次', ' runs')}</small>}
      </td>
      <td data-label={runs}><Bar value={period.runs} max={maxRuns} />{number(period.runs)}</td>
      <td data-label={tokens}>
        {period.tokens !== null && <Bar value={period.tokens} max={maxTokens} />}
        {!period.runs ? t('无运行', 'No runs') : period.tokens === null ? t('待核对', 'Unverified') : number(period.tokens)}
        {period.metered < period.runs && <small className="cm-warning">{t('缺 ', 'Missing ')}{number(period.runs - period.metered)}{t(' 次', ' runs')}</small>}
      </td>
    </tr>)}</tbody>
  </table>
}

export function Usage({ view }: { view: ViewProps }) {
  const [days, setDays] = useState('30')
  const { data, error, retry } = usePage<UsageTrends>(view, '/api/community/admin/usage/trends?days=' + days)
  const report = data?.days === Number(days) ? data : undefined
  const models = report?.models ?? []
  const total = (field: 'succeeded' | 'failed' | 'stopped') => number(models.reduce((sum, row) => sum + row[field], 0))
  const success = t('成功', 'Succeeded')
  const failed = t('失败', 'Failed')
  const stopped = t('已停止', 'Stopped')
  const locale = getLocale()
  return <>
    <div className="cm-between">
      <WindowPicker label={t('运行统计时段', 'Run period')} days={days} change={setDays} />
      <Button onClick={view.refresh}><RefreshCw size={16} aria-hidden="true" />{t('刷新用量', 'Refresh usage')}</Button>
    </div>
    {(!report || error) && <Loading error={error} retry={retry} />}
    {report && <>
      <p className="cm-meta">{windowLabel(report)}</p>
      {!models.length ? <p className="cm-meta">{t('此期间暂无已结束的助手运行。', 'No completed runs in this period.')}</p> : <>
        <dl className="cm-summary">
          <div><dt>{success}</dt><dd>{total('succeeded')}</dd></div>
          <div><dt>{failed}</dt><dd>{total('failed')}</dd></div>
          <div><dt>{stopped}</dt><dd>{total('stopped')}</dd></div>
        </dl>
        <Trends data={report} />
        <p className="cm-footnote">{t(
          '来源 · Pi 运行记录。按结束时间统计，按运行编号去重。费用采用供应商回报或调用时的模型价格。趋势只汇总已知用量，按模型汇总时费用缺失则留空。',
          'Pi runs by finish time, counted once per run ID. Spend uses reported costs or model rates at request time. Trends sum known usage. Incomplete model totals are blank.',
        )}</p>
        <h2>{t('各模型用量', 'Usage by model')}</h2>
        {models.map(row => <article className="cm-line" key={row.model}>
          <div className="cm-between">
            <h3>{row.model || t('未载入模型', 'No model loaded')}</h3>
            <span className="cm-meta">{success} {number(row.succeeded)} · {failed} {number(row.failed)} · {stopped} {number(row.stopped)}</span>
          </div>
          <dl className="cm-usage">
            <div><dt>{t('输入令牌', 'Input tokens')}</dt><dd>{row.inputTokens?.toLocaleString(locale) ?? t('待核对', 'Unverified')}</dd></div>
            <div><dt>{t('输出令牌', 'Output tokens')}</dt><dd>{row.outputTokens?.toLocaleString(locale) ?? t('待核对', 'Unverified')}</dd></div>
            <div><dt>{t('令牌总量', 'Total tokens')}</dt><dd>{row.totalTokens?.toLocaleString(locale) ?? t('待核对', 'Unverified')}</dd></div>
            <div><dt>{t('费用（美元）', 'Cost (USD)')}</dt><dd>{row.cost?.toLocaleString(locale, { maximumFractionDigits: 12 })}</dd></div>
          </dl>
          {row.metered < row.succeeded + row.failed + row.stopped && <p className="cm-warning">{t(
            '仅 ' + number(row.metered) + ' 次运行返回了令牌用量。', 'Runs reporting token usage · ' + number(row.metered),
          )}</p>}
        </article>)}
      </>}
    </>}
  </>
}
