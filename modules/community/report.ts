import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../../packages/contracts/server.ts'
import { monthStart, previousMonth } from './database.ts'
import { timeZone, type Attendance, type Evidence, type Report } from './model.ts'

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
    source: 'Vivian 社群 · 活动登记簿、预约席位与现场签到表（含演示数据）',
    eventCount: records.length,
    registrations: records.reduce((n, item) => n + item.registrations, 0),
    knownCheckIns: records.reduce((n, item) => n + (item.checkedIn ?? 0), 0),
    missingEvents: records.filter(item => item.registrations > 0 && item.checkedIn === null).length,
    lowest: categories.filter(item => item.rate === lowestRate).map(item => item.category), categories, records,
  }
}
