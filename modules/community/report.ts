import type { DatabaseSync } from 'node:sqlite'
import { product } from '../../products/config.ts'
import { UserError } from '../../packages/contracts/server.ts'
import { localTime, monthStart, previousMonth } from './database.ts'
import { timeZone, type Attendance, type Evidence, type Report, type ReportWindow, type RequestSummary } from './model.ts'

export const dayMs = 86400000

export function reportWindow(days = '30'): ReportWindow {
  if (!['7', '30', '90'].includes(days)) throw new UserError('请求数据格式有误')
  const until = Date.now()
  const today = Date.parse(localTime(until).slice(0, 10) + 'T00:00:00+08:00')
  return { days: Number(days), from: today - (Number(days) - 1) * dayMs, until, timeZone }
}

export function requestSummary(db: DatabaseSync, advisorId: string, days = 'all'): RequestSummary {
  const range: ReportWindow = days === 'all' ? { days: 0, from: 0, until: Date.now(), timeZone } : reportWindow(days)
  const row = db.prepare(`WITH assigned AS (
      SELECT status, createdAt, (SELECT min(sentAt) FROM community_replies WHERE requestId=t.id) AS firstReply
      FROM community_requests t WHERE advisorId=? AND roomId IS NOT NULL AND createdAt BETWEEN ? AND ?
    ), times AS (
      SELECT status, createdAt, CASE WHEN firstReply BETWEEN createdAt AND ? THEN firstReply-createdAt END AS delay
      FROM assigned
    )
    SELECT count(*) AS total, count(*) FILTER (WHERE status='待接手') AS pending,
      count(*) FILTER (WHERE status='跟进中') AS active, count(*) FILTER (WHERE status='已办结') AS resolved,
      min(createdAt) FILTER (WHERE status='待接手') AS oldestPending,
      count(delay) AS replied, avg(delay) AS meanReplyMs
    FROM times`).get(advisorId, range.from, range.until, range.until)!
  return {
    ...range, total: Number(row.total), replied: Number(row.replied),
    counts: { 待接手: Number(row.pending), 跟进中: Number(row.active), 已办结: Number(row.resolved) },
    oldestPending: row.oldestPending as number | null, meanReplyMs: row.meanReplyMs as number | null,
  }
}

export function attendanceReport(db: DatabaseSync, month = previousMonth()): Report {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new UserError('统计月份请使用 YYYY-MM 格式。')
  const first = monthStart(month)
  const lastDay = new Date(month + '-01T00:00:00Z')
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0)
  const records = db.prepare(`SELECT e.id,e.title,e.category,e.checkedIn,e.version,
    date(e.start / 1000, 'unixepoch', '+8 hours') AS date, COALESCE(SUM(b.seats),0) AS registrations
    FROM community_events e LEFT JOIN community_bookings b ON e.id=b.eventId
    WHERE e.start>=? AND e.start<? AND e.start<=? GROUP BY e.id ORDER BY e.start`)
    .all(first, lastDay.getTime() + 16 * 3600000, Date.now()) as Evidence[]
  const groups = new Map<string, Evidence[]>()
  for (const record of records) {
    const events = groups.get(record.category) ?? []
    events.push(record)
    groups.set(record.category, events)
  }
  const categories = [...groups].map(([category, rows]): Attendance => {
    const registrations = rows.reduce((n, item) => n + item.registrations, 0)
    const missing = rows.some(item => item.registrations > 0 && item.checkedIn === null)
    const checkedIn = missing ? null : rows.reduce((n, item) => n + (item.checkedIn ?? 0), 0)
    const rate = registrations && checkedIn !== null ? checkedIn / registrations : null
    return { category, events: rows.length, registrations, checkedIn, rate,
      quality: !registrations ? '不适用' : missing ? '数据不完整' : '完整' }
  })
  const lowestRate = Math.min(...categories.map(row => row.rate ?? Infinity))
  return {
    month, timeZone, period: `${month}-01 至 ${lastDay.toISOString().slice(0, 10)}`,
    definition: '按开场时间统计已开场活动。到场率 = 有效签到人数 ÷ 报名人数。报名含同行席位，扣除取消。零报名及缺签到的类别不参与排名。',
    source: product.name + ' 社群 · 活动登记簿、预约席位与现场签到表（含演示数据）',
    eventCount: records.length,
    registrations: records.reduce((n, item) => n + item.registrations, 0),
    knownCheckIns: records.reduce((n, item) => n + (item.checkedIn ?? 0), 0),
    missingEvents: records.filter(item => item.registrations > 0 && item.checkedIn === null).length,
    lowest: categories.filter(item => item.rate === lowestRate).map(item => item.category), categories, records,
  }
}
