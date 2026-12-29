import type { DatabaseSync } from 'node:sqlite'
import type { Context } from 'hono'
import { z } from 'zod'
import type { User } from '../../packages/contracts/index.ts'
import { UserError, type App, type AppEnv, type Services } from '../../packages/contracts/server.ts'
import { upcoming, write } from './database.ts'
import { eventReport, eventTotals } from './eventReport.ts'
import type { EventBooking, EventDeskData, EventInfo, EventVisit } from './model.ts'

const checkinSchema = z.strictObject({
  userId: z.string().min(1), attendees: z.int().positive(), bookingVersion: z.int().positive().optional(),
  confirmed: z.literal(true),
})
const planSchema = z.strictObject({
  revision: z.string().length(64), plan: z.string().trim().min(1).max(4000), confirmed: z.literal(true),
})

export function memberEvents(db: DatabaseSync, userId: string) {
  const visits = db.prepare(`SELECT e.id,e.title,e.start,e.location FROM community_events e
    JOIN community_bookings b ON b.eventId=e.id AND b.userId=? AND b.seats>0
    LEFT JOIN community_checkins c ON c.eventId=e.id AND c.userId=b.userId
    WHERE e.start<=? OR c.userId IS NOT NULL ORDER BY e.start DESC`).all(userId, Date.now()) as EventInfo[]
  const visited = new Set(visits.map(event => event.id))
  return { visits, events: upcoming(db, userId).filter(event => !visited.has(event.id)) }
}

function visit(db: DatabaseSync, eventId: string, userId: string): EventVisit {
  const row = db.prepare(`SELECT e.id,e.title,e.start,e.location,coalesce(b.seats,0) AS seats,
      coalesce(c.attendees,0) AS attendees
    FROM community_events e LEFT JOIN community_bookings b ON b.eventId=e.id AND b.userId=?
    LEFT JOIN community_checkins c ON c.eventId=e.id AND c.userId=b.userId WHERE e.id=?`)
    .get(userId, eventId) as Omit<EventVisit, 'checkedIn'> | undefined
  if (!row) throw new UserError('活动不存在。', 404)
  return { ...row, checkedIn: row.attendees > 0 }
}

function desk(services: Services, eventId: string, origin: string): EventDeskData {
  const event = eventTotals(services.db, eventId)
  const link = new URL(new URL(origin).origin)
  link.searchParams.set('event', event.id)
  const accounts = new Map(services.users().map(user => [user.id, user.name]))
  const rows = services.db.prepare(`SELECT b.userId,b.seats,b.version,coalesce(c.attendees,0) AS attendees
    FROM community_bookings b LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
    WHERE b.eventId=? AND b.seats>0 ORDER BY attendees,b.rowid`).all(eventId) as Omit<EventBooking, 'name'>[]
  const bookings = rows.filter(row => accounts.has(row.userId)).map(row => ({ ...row, name: accounts.get(row.userId)! }))
  return { ...event, bookings, link: link.href, started: event.start <= Date.now() }
}

function checkIn(services: Services, eventId: string, adminId: string, input: z.infer<typeof checkinSchema>) {
  const { db } = services
  const { userId, attendees, bookingVersion } = input
  const booking = db.prepare(`SELECT b.seats,b.version,c.attendees FROM community_bookings b
    LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
    WHERE b.eventId=? AND b.userId=? AND b.seats>0`).get(eventId, userId)
  const account = services.users().find(user => user.id === userId)
  if (!booking || !account) throw new UserError('该账号没有有效预约。', 409)
  if (booking.attendees === attendees) return
  if (booking.attendees !== null) throw new UserError('该账号已签到，请核对到场人数。', 409)
  if (bookingVersion !== undefined && booking.version !== bookingVersion) throw new UserError('预约已变更，请核对当前人数。', 409)
  if (attendees > Number(booking.seats)) throw new UserError('签到人数不能超过报名人数。')
  db.prepare(`INSERT INTO community_checkins(eventId,userId,attendees,adminId,checkedAt) VALUES (?,?,?,?,?)`)
    .run(eventId, userId, attendees, adminId, Date.now())
  // Historical headcounts can already include these guests. Treat verified arrivals as a lower bound.
  db.prepare(`UPDATE community_events SET checkedIn=max(coalesce(checkedIn,0),
    (SELECT sum(attendees) FROM community_checkins WHERE eventId=?)),version=version+1 WHERE id=?`).run(eventId, eventId)
  return account
}

type Access = {
  current: (c: Context<AppEnv>, admin?: boolean) => User
  read: <T>(c: Context<AppEnv>, schema: z.ZodType<T>) => Promise<T>
  broadcast: (key: string, adminOnly?: boolean) => void
}

export function mountEvents(app: App, services: Services, { current, read, broadcast }: Access) {
  const { db } = services
  const path = '/api/community/admin/events'
  app.get('/api/community/events/:id', c => c.json(visit(db, c.req.param('id'), current(c).id)))
  app.get(path, c => {
    current(c, true)
    return c.json(db.prepare('SELECT id,title,start,location FROM community_events ORDER BY start DESC').all())
  })
  app.get(`${path}/:id`, c => {
    current(c, true)
    return c.json(desk(services, c.req.param('id'), process.env.BETTER_AUTH_URL || c.req.url))
  })
  app.post(`${path}/:id/checkin`, async c => {
    const input = await read(c, checkinSchema)
    const admin = current(c, true)
    const id = c.req.param('id')
    write(db, () => {
      const account = checkIn(services, id, admin.id, input)
      if (!account) return
      broadcast(id, true)
      if (account.role !== 'admin') services.notify(account.id, 'community', id)
    })
    return c.json({ ok: true })
  })
  app.get(`${path}/:id/report`, c => {
    const admin = current(c, true)
    return c.json(write(db, () => eventReport(db, c.req.param('id'), admin.id)))
  })
  app.post(`${path}/:id/followup`, async c => {
    const { revision, plan } = await read(c, planSchema)
    const admin = current(c, true)
    const id = c.req.param('id')
    write(db, () => {
      const report = eventReport(db, id, admin.id)
      if (report.revision !== revision) throw new UserError('会后报告已更新，请重新核对。', 409)
      if (report.plan === plan) return
      if (report.plan) throw new UserError('已确认其他跟进计划，请刷新查看。', 409)
      db.prepare(`INSERT INTO community_event_plans(eventId,adminId,revision,plan,confirmedAt) VALUES (?,?,?,?,?)`)
        .run(id, admin.id, revision, plan, report.generatedAt)
      services.notify(admin.id, 'community', id)
    })
    return c.json({ ok: true })
  })
}
