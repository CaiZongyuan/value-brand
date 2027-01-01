import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { z } from 'zod'
import { TestApp, type TestContext } from '../../../tests/helpers/router.ts'
import {
  appointmentAdminPath, appointmentIntent, appointmentPath, appointmentReview, appointmentSettings, appointmentSubmission,
  appointmentToolName, type AppointmentAdmin, type AppointmentCommand, type AppointmentPage, type AppointmentPublication,
  type AppointmentReceipt, type AppointmentRecord, type AppointmentSettings,
} from '../../../packages/contracts/appointment.ts'
import { jsonPost, type Attachment, type Draft, type Message, type User } from '../../../packages/contracts/index.ts'
import { UserError, type Community, type Run, type Services, type ToolSpec } from '../../../packages/contracts/server.ts'
import { registeredDevice } from '../../../packages/devices/registry.ts'
import { mountTestPersonal } from '../../../packages/personal/tests/host.ts'
import { assistantTemplates, saveTemplate, templateSchema } from '../assistants.ts'
import { initialize, memberFor, membership, person, requireChange, reserve, upcoming, visibleEntries, write } from '../database.ts'
import { eventReport, eventTotals } from '../eventReport.ts'
import type { EventBooking, EventDeskData, EventInfo, EventVisit, ServicesPage, Workspace } from '../model.ts'
import { attendanceReport, requestSummary } from '../report.ts'
import { handoffSchema, sendReply, submit, tickets, updateTicket } from '../requests.ts'
import { recordUsage, usageReport, usageTrends } from '../usage.ts'

const version = z.int().nonnegative()
const shortText = z.string().trim().min(1).max(80)
const entrySchema = z.strictObject({
  id: z.string().min(1).max(64), version, kind: z.enum(['guide', 'benefit']), title: shortText,
  body: z.string().trim().min(1).max(3000), audience: z.enum(['group', 'public', 'internal']),
  groupName: z.string().trim().max(40),
})
const eventSchema = z.strictObject({
  id: z.uuid(), title: shortText, category: shortText, location: shortText, description: z.string().trim().min(1).max(500),
  start: z.iso.datetime({ local: true, precision: -1 }), capacity: z.int().min(1).max(10000),
})
const checkinSchema = z.strictObject({
  userId: z.string().min(1), attendees: z.int().positive(), bookingVersion: z.int().positive().optional(),
  confirmed: z.literal(true),
})
const planSchema = z.strictObject({
  revision: z.string().length(64), plan: z.string().trim().min(1).max(4000), confirmed: z.literal(true),
})

type Grant = { memberId: string; coachId: string; grantId: string; version: number }
type AppointmentRow = Pick<AppointmentRecord, 'id' | 'start' | 'version' | 'contentVersion' | 'status'> & Omit<Grant, 'version'>
type Review = z.infer<typeof appointmentReview>

const denied = () => new UserError('账号授权已失效', 403)
const conflict = () => new UserError('内容已更新，请重新查看后再提交。', 409)

function fingerprint({ source, command }: Review) {
  return createHash('sha256').update(JSON.stringify({ source, command })).digest('hex')
}

async function readJson<T>(c: TestContext, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) throw new UserError('提交内容不完整或格式有误，请检查后重试。')
  return parsed.data
}

function memberEvents(db: DatabaseSync, userId: string) {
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
  db.prepare(`UPDATE community_events SET checkedIn=max(coalesce(checkedIn,0),
    (SELECT sum(attendees) FROM community_checkins WHERE eventId=?)),version=version+1 WHERE id=?`).run(eventId, eventId)
  return account
}

function mountTestAppointments(app: TestApp, services: Services, current: (c: TestContext, admin?: boolean) => User) {
  const { db } = services
  write(db, () => db.exec(
    `CREATE TABLE IF NOT EXISTS community_appointment_plugin (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, contentVersion INTEGER NOT NULL, start INTEGER
    );
    INSERT OR IGNORE INTO community_appointment_plugin VALUES (1,0,0,NULL);
    CREATE TABLE IF NOT EXISTS community_appointment_grants (
      memberId TEXT PRIMARY KEY, coachId TEXT, grantId TEXT UNIQUE NOT NULL, version INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS community_coach ON community_appointment_grants(coachId);
    CREATE TABLE IF NOT EXISTS community_appointments (
      id TEXT PRIMARY KEY, grantId TEXT NOT NULL, memberId TEXT NOT NULL, coachId TEXT NOT NULL,
      start INTEGER NOT NULL, contentVersion INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending', appliedAt INTEGER NOT NULL, approvedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS community_member_appointments ON community_appointments(memberId,start);
    CREATE INDEX IF NOT EXISTS community_coach_appointments ON community_appointments(coachId,start);
    CREATE UNIQUE INDEX IF NOT EXISTS community_appointment_member_slot ON community_appointments(memberId,start)
      WHERE status IN ('pending','approved');
    CREATE UNIQUE INDEX IF NOT EXISTS community_appointment_coach_slot ON community_appointments(coachId,start)
      WHERE status='approved';
    CREATE TABLE IF NOT EXISTS community_appointment_operations (
      requestId TEXT PRIMARY KEY, actorId TEXT NOT NULL, sessionId TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
      expiresAt INTEGER NOT NULL, receipt TEXT
    );
    CREATE INDEX IF NOT EXISTS community_pending_appointments ON community_appointment_operations(expiresAt)
      WHERE receipt IS NULL;`))

  function publication(): AppointmentPublication {
    const row = db.prepare('SELECT * FROM community_appointment_plugin WHERE id=1').get()!
    return { enabled: !!row.enabled, contentVersion: Number(row.contentVersion), start: row.start as number | null }
  }

  function actor(c: TestContext, admin = false) {
    const user = current(c, admin)
    const session = c.get('authSession')
    if (!session || !db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
      .get(session.id, user.id, new Date().toISOString())) throw new UserError('请重新登录', 401)
    return { user, sessionId: session.id }
  }

  function notify(ids: Iterable<string>) {
    for (const id of new Set(ids)) services.notify(id, 'community', 'appointments')
  }

  function adminPage(): AppointmentAdmin {
    const users = services.users()
    const grants = db.prepare('SELECT * FROM community_appointment_grants').all() as Grant[]
    const byMember = new Map(grants.map(grant => [grant.memberId, grant]))
    return { ...publication(), people: users.map(person), members: users.filter(user => user.role === 'user').map(user => {
      const grant = byMember.get(user.id)
      return { ...person(user), coachId: grant?.coachId ?? null, version: grant?.version ?? 0 }
    }) }
  }

  function configure(input: AppointmentSettings) {
    const users = services.users()
    if (input.action !== 'assign') {
      const start = input.action === 'publish' ? input.start : null
      if (start !== null && start <= Date.now()) throw new UserError('请设置未来的活动时间。')
      requireChange(db.prepare(`UPDATE community_appointment_plugin SET enabled=?,start=?,contentVersion=contentVersion+1
        WHERE id=1 AND contentVersion=?`).run(Number(start !== null), start, input.contentVersion).changes)
      notify(users.map(user => user.id))
      return
    }
    const { memberId, coachId, version: ver } = input
    if (!users.some(u => u.role === 'user' && u.id === memberId) || coachId === memberId ||
        (coachId !== null && !users.some(u => u.id === coachId))) throw denied()
    const previous = db.prepare('SELECT * FROM community_appointment_grants WHERE memberId=?').get(memberId) as Grant | undefined
    if ((previous?.version ?? 0) !== ver) throw conflict()
    if ((previous?.coachId ?? null) === coachId) return
    db.prepare(`INSERT INTO community_appointment_grants VALUES (?,?,?,1) ON CONFLICT(memberId) DO UPDATE
      SET coachId=excluded.coachId,grantId=excluded.grantId,version=version+1`).run(memberId, coachId, randomUUID())
    db.prepare(`UPDATE community_appointments SET status='revoked',version=version+1
      WHERE memberId=? AND status='pending'`).run(memberId)
    notify(users.filter(u => u.role === 'admin' || [memberId, coachId, previous?.coachId].includes(u.id)).map(u => u.id))
  }

  function grantsFor(id: string) {
    return db.prepare(`SELECT * FROM community_appointment_grants WHERE coachId IS NOT NULL
      AND (memberId=? OR coachId=?)`).all(id, id) as Grant[]
  }

  function openSlot({ start }: AppointmentPublication, grant: Grant) {
    if (start === null || start <= Date.now()) return false
    return !db.prepare(`SELECT 1 FROM community_appointments WHERE start=? AND
      ((coachId=? AND status='approved') OR (memberId=? AND status IN ('pending','approved')))`)
      .get(start, grant.coachId, grant.memberId)
  }

  function page(user: User): AppointmentPage {
    const plugin = publication()
    const result: AppointmentPage = { ...plugin, coach: null, actions: [], records: [] }
    if (!plugin.enabled) return result
    const users = new Map(services.users().map(u => [u.id, u]))
    const grants = grantsFor(user.id).filter(g => users.get(g.memberId)?.role === 'user' && users.has(g.coachId))
    if (!grants.length && user.role !== 'admin') result.start = null
    const active = new Map(grants.map(g => [g.grantId, g]))
    const own = grants.find(g => g.memberId === user.id)
    const rows = db.prepare(`SELECT * FROM community_appointments WHERE memberId=? OR coachId=? ORDER BY start DESC,rowid DESC`)
      .all(user.id, user.id) as AppointmentRow[]
    const now = Date.now()
    function action(grant: Grant, counterpart: string, start: number, row?: AppointmentRow): AppointmentCommand {
      return { actorId: user.id, grantId: grant.grantId, memberVersion: membership(db, grant.memberId).version,
        coachVersion: membership(db, grant.coachId).version, contentVersion: plugin.contentVersion, start, counterpart,
        action: row ? 'approve' : 'apply', appointmentId: row?.id ?? null, expectedVersion: row?.version ?? 0 }
    }
    if (own && plugin.start !== null) {
      result.coach = users.get(own.coachId)!.name
      if (openSlot(plugin, own)) result.actions.push(action(own, result.coach, plugin.start))
    }
    for (const row of rows) {
      const member = row.memberId === user.id && user.role === 'user'
      const grant = active.get(row.grantId)
      if (!member && (!grant || grant.coachId !== user.id)) continue
      const counterpart = users.get(member ? row.coachId : row.memberId)?.name ?? ''
      const { id, start, version: ver, status, contentVersion } = row
      result.records.push({ id, start, version: ver, status, contentVersion, role: member ? 'member' : 'coach', counterpart })
      if (!member && grant && status === 'pending' && start > now) result.actions.push(action(grant, counterpart, start, row))
    }
    return result
  }

  function authorize(user: User, command: AppointmentCommand) {
    const plugin = publication()
    if (command.actorId !== user.id || !plugin.enabled) throw denied()
    const grant = db.prepare('SELECT * FROM community_appointment_grants WHERE grantId=? AND coachId IS NOT NULL')
      .get(command.grantId) as Grant | undefined
    const applying = command.action === 'apply'
    if (!grant || (applying ? grant.memberId : grant.coachId) !== user.id) throw denied()
    const users = services.users()
    const member = users.find(u => u.role === 'user' && u.id === grant.memberId)
    const coach = users.find(u => u.id === grant.coachId)
    if (!member || !coach) throw denied()
    if (command.contentVersion !== plugin.contentVersion || command.memberVersion !== membership(db, member.id).version ||
        command.coachVersion !== membership(db, coach.id).version || command.counterpart !== (applying ? coach : member).name) {
      throw conflict()
    }
    return { plugin, grant }
  }

  function checkAssistant(user: User, sessionId: string, { source, command }: Review) {
    if (source.kind !== 'assistant') return
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_device_steps'").get()) throw denied()
    const latest = db.prepare(`SELECT d.id AS deviceId, s.result FROM chat_runs r
      JOIN chat_execution e ON e.sourceId=r.sourceId
      JOIN device_registrations d ON d.id=e.deviceId AND d.userId=r.requesterId
      JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
      JOIN agent_device_steps s ON s.runId=r.id AND s.step GLOB 'round:*'
      WHERE r.id=? AND r.requesterId=? AND r.status='running' AND d.sessionId=?
        AND json_extract(a.progress,'$.status')='running' AND json_extract(a.progress,'$.runtime')='device'
        AND NOT EXISTS (SELECT 1 FROM agent_device_steps WHERE runId=r.id AND step IN ('finish','tool:' || ?))
      ORDER BY s.rowid DESC LIMIT 1`).get(source.runId, user.id, sessionId, source.callId)
    if (!latest?.result) throw denied()
    const device = registeredDevice(db, user.id, String(latest.deviceId))
    if (!device.online || !device.tools.includes(appointmentToolName)) throw denied()
    const turn: AssistantMessage = JSON.parse(String(latest.result))
    const call = turn.content.find(item => item.type === 'toolCall' && item.id === source.callId)
    if (call?.type !== 'toolCall' || call.name !== appointmentToolName) throw denied()
    const intent = appointmentIntent.safeParse(call.arguments)
    if (!intent.success) throw denied()
    const { action, appointmentId, contentVersion } = intent.data
    if (action !== command.action || (appointmentId !== undefined && appointmentId !== command.appointmentId) ||
        (contentVersion !== undefined && contentVersion !== command.contentVersion)) throw denied()
  }

  function available({ plugin, grant }: ReturnType<typeof authorize>, command: AppointmentCommand) {
    if (command.action === 'apply') {
      if (command.appointmentId !== null || command.expectedVersion !== 0 || command.start !== plugin.start ||
          !openSlot(plugin, grant)) throw conflict()
      return
    }
    if (command.start <= Date.now() || !db.prepare(`SELECT 1 FROM community_appointments WHERE id=? AND grantId=?
      AND start=? AND version=? AND status='pending'`)
      .get(command.appointmentId, grant.grantId, command.start, command.expectedVersion)) throw conflict()
  }

  function apply(grant: Grant, command: AppointmentCommand): AppointmentReceipt {
    const { memberId, coachId, grantId } = grant
    const { start, contentVersion, appointmentId, expectedVersion } = command
    const affected = [memberId, coachId]
    const id = appointmentId ?? randomUUID()
    if (command.action === 'apply') {
      db.prepare(`INSERT INTO community_appointments (id,grantId,memberId,coachId,start,contentVersion,appliedAt)
        VALUES (?,?,?,?,?,?,?)`).run(id, grantId, memberId, coachId, start, contentVersion, Date.now())
    } else {
      requireChange(db.prepare(`UPDATE community_appointments SET status='approved',approvedAt=?,version=version+1
        WHERE id=? AND grantId=? AND version=? AND status='pending'`).run(Date.now(), id, grantId, expectedVersion).changes)
      const full = db.prepare(`UPDATE community_appointments SET status='full',version=version+1
        WHERE coachId=? AND start=? AND status='pending' RETURNING memberId`).all(coachId, start)
      for (const row of full) affected.push(String(row.memberId))
    }
    notify(affected)
    return { id, start, status: command.action === 'apply' ? 'pending' : 'approved', version: expectedVersion + 1 }
  }

  app.get(appointmentAdminPath, c => {
    actor(c, true)
    return c.json(adminPage())
  })
  app.post(appointmentAdminPath, async c => {
    const input = await readJson(c, appointmentSettings)
    write(db, () => {
      actor(c, true)
      configure(input)
    })
    return c.json({ ok: true })
  })
  app.get(appointmentPath, c => c.json(page(actor(c).user)))
  app.post(appointmentPath + '/prepare', async c => {
    const review = await readJson(c, appointmentReview)
    return c.json(write(db, () => {
      const now = Date.now()
      db.prepare('DELETE FROM community_appointment_operations WHERE receipt IS NULL AND expiresAt<=?').run(now)
      const { user, sessionId } = actor(c)
      available(authorize(user, review.command), review.command)
      checkAssistant(user, sessionId, review)
      const pending = db.prepare('SELECT count(*) AS n FROM community_appointment_operations WHERE receipt IS NULL AND actorId=?').get(user.id)!
      if (Number(pending.n) >= 32) throw new UserError('插件请求过多，请稍后重试', 429)
      const ticket = { requestId: randomUUID(), expiresAt: now + 120_000 }
      db.prepare('INSERT INTO community_appointment_operations VALUES (?,?,?,?,?,?,NULL)')
        .run(ticket.requestId, user.id, sessionId, review.source.kind, fingerprint(review), ticket.expiresAt)
      return ticket
    }))
  })
  app.post(appointmentPath, async c => {
    const { requestId, source, command } = await readJson(c, appointmentSubmission)
    return c.json(write(db, () => {
      const { user, sessionId } = actor(c)
      const access = authorize(user, command)
      const ticket = db.prepare(`SELECT scope,expiresAt,receipt FROM community_appointment_operations
        WHERE requestId=? AND actorId=? AND sessionId=?`).get(requestId, user.id, sessionId)
      if (!ticket || ticket.scope !== fingerprint({ source, command })) throw denied()
      if (ticket.receipt) return JSON.parse(String(ticket.receipt)) as AppointmentReceipt
      if (Number(ticket.expiresAt) <= Date.now()) throw denied()
      available(access, command)
      checkAssistant(user, sessionId, { source, command })
      const receipt = apply(access.grant, command)
      db.prepare('UPDATE community_appointment_operations SET receipt=? WHERE requestId=?').run(JSON.stringify(receipt), requestId)
      return receipt
    }))
  })

  return (user: User) => user.role === 'admin' || (publication().enabled && (grantsFor(user.id).length > 0 ||
    !!db.prepare('SELECT 1 FROM community_appointments WHERE memberId=?').get(user.id)))
}

function mountTestCommunity(app: TestApp, services: Services): Community {
  const { db, notify } = services
  let closed = false
  const enabled = () => services.community && !closed
  const empty = { instructions: '', tools: [] }
  if (!services.community) return { context: () => empty, close() {} }
  initialize(db)
  const assistants = assistantTemplates(db)

  function current(c: TestContext, admin = false) {
    if (!enabled()) throw new UserError('社群服务已停用。', 404)
    const identity = c.get('user')
    const user = services.users().find(item => item.id === identity?.id)
    if (!user) throw new UserError('请重新登录。', 401)
    if (admin && (identity.role !== 'admin' || user.role !== 'admin')) throw new UserError('仅管理员可访问。', 403)
    return user
  }
  const appointments = mountTestAppointments(app, services, current)
  function broadcast(key: string, adminOnly = false) {
    for (const user of services.users()) {
      if (!adminOnly || user.role === 'admin') notify(user.id, 'community', key)
    }
  }

  app.get('/api/community/events/:id', c => c.json(visit(db, c.req.param('id'), current(c).id)))
  app.get('/api/community/admin/events', c => {
    current(c, true)
    return c.json(db.prepare('SELECT id,title,start,location FROM community_events ORDER BY start DESC').all())
  })
  app.get('/api/community/admin/events/:id', c => {
    current(c, true)
    return c.json(desk(services, c.req.param('id'), process.env.BETTER_AUTH_URL || c.req.url))
  })
  app.post('/api/community/admin/events/:id/checkin', async c => {
    const input = await readJson(c, checkinSchema)
    const adminUser = current(c, true)
    const id = c.req.param('id')
    write(db, () => {
      const account = checkIn(services, id, adminUser.id, input)
      if (!account) return
      broadcast(id, true)
      if (account.role !== 'admin') services.notify(account.id, 'community', id)
    })
    return c.json({ ok: true })
  })
  app.get('/api/community/admin/events/:id/report', c => {
    const adminUser = current(c, true)
    return c.json(write(db, () => eventReport(db, c.req.param('id'), adminUser.id)))
  })
  app.post('/api/community/admin/events/:id/followup', async c => {
    const { revision, plan } = await readJson(c, planSchema)
    const adminUser = current(c, true)
    const id = c.req.param('id')
    write(db, () => {
      const report = eventReport(db, id, adminUser.id)
      if (report.revision !== revision) throw new UserError('会后报告已更新，请重新核对。', 409)
      if (report.plan === plan) return
      if (report.plan) throw new UserError('已确认其他跟进计划，请刷新查看。', 409)
      db.prepare(`INSERT INTO community_event_plans(eventId,adminId,revision,plan,confirmedAt) VALUES (?,?,?,?,?)`)
        .run(id, adminUser.id, revision, plan, report.generatedAt)
      services.notify(adminUser.id, 'community', id)
    })
    return c.json({ ok: true })
  })

  app.get('/api/community', c => {
    const user = current(c)
    const member = memberFor(db, user, services.users())
    const page = { member, ...memberEvents(db, user.id), tickets: tickets(services, user, false),
      entries: visibleEntries(db, 'private', member.groupName) } satisfies ServicesPage
    return c.json({ ...page, appointments: appointments(user) })
  })
  app.post('/api/community/events/:id/book', async c => {
    const data = await readJson(c, z.strictObject({ seats: z.int().min(0).max(4), version }))
    const user = current(c)
    write(db, () => reserve(services, user, c.req.param('id'), data.seats, data.version))
    return c.json({ ok: true })
  })
  app.post('/api/community/requests', async c => {
    const data = await readJson(c, handoffSchema)
    return c.json(submit(services, current(c), data))
  })
  app.get('/api/community/admin', c => {
    const advisor = current(c, true)
    const users = services.users()
    return c.json({
      advisors: users.filter(user => user.role === 'admin').map(person),
      members: users.filter(user => user.role === 'user').map(user => memberFor(db, user, users)),
      tickets: tickets(services, advisor, true), entries: visibleEntries(db, 'ops'),
      report: attendanceReport(db, c.req.query('month')), events: upcoming(db, advisor.id),
    } satisfies Workspace)
  })
  app.get('/api/community/admin/assistants', c => {
    current(c, true)
    return c.json(assistants.overview(services.users()))
  })
  app.post('/api/community/admin/assistants', async c => {
    const template = await readJson(c, templateSchema)
    current(c, true)
    saveTemplate(services, template)
    return c.json({ ok: true })
  })
  app.get('/api/community/admin/usage', c => {
    current(c, true)
    return c.json(usageReport(db))
  })
  app.get('/api/community/admin/usage/trends', c => {
    current(c, true)
    return c.json(usageTrends(db, c.req.query('days')))
  })
  app.get('/api/community/admin/requests/summary', c => {
    const advisor = current(c, true)
    return c.json(requestSummary(db, advisor.id, c.req.query('days')))
  })
  app.post('/api/community/admin/members/:id', async c => {
    const input = await readJson(c, z.strictObject({ groupName: z.string().trim().min(1).max(40), advisorId: z.string(), version }))
    current(c, true)
    const id = c.req.param('id')
    const accounts = services.users()
    if (!accounts.some(user => user.role === 'user' && user.id === id) ||
        !accounts.some(user => user.role === 'admin' && user.id === input.advisorId)) {
      throw new UserError('请选择有效的会员和顾问。')
    }
    write(db, () => {
      const saved = input.version === 0
        ? db.prepare('INSERT OR IGNORE INTO community_members VALUES (?,?,?,1)').run(id, input.groupName, input.advisorId)
        : db.prepare(`UPDATE community_members SET groupName=?, advisorId=?, version=version+1 WHERE userId=? AND version=?`)
          .run(input.groupName, input.advisorId, id, input.version)
      requireChange(saved.changes)
      notify(id, 'community', id)
      broadcast(id, true)
    })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/entries', async c => {
    const entry = await readJson(c, entrySchema)
    current(c, true)
    if (entry.audience === 'group' && !entry.groupName) throw new UserError('请指定可见分组。')
    const fields = [entry.kind, entry.title, entry.body, entry.audience, entry.audience === 'group' ? entry.groupName : '']
    write(db, () => {
      const result = entry.version === 0
        ? db.prepare(`INSERT OR IGNORE INTO community_entries (kind,title,body,audience,groupName,id) VALUES (?,?,?,?,?,?)`)
          .run(...fields, entry.id)
        : db.prepare(`UPDATE community_entries SET kind=?,title=?,body=?,audience=?,groupName=?,version=version+1
            WHERE id=? AND version=?`).run(...fields, entry.id, entry.version)
      requireChange(result.changes)
      broadcast('entries')
    })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/events', async c => {
    const event = await readJson(c, eventSchema)
    current(c, true)
    const start = Date.parse(event.start + ':00+08:00')
    if (!Number.isFinite(start) || start <= Date.now()) throw new UserError('请设置未来的活动时间。')
    write(db, () => {
      requireChange(db.prepare(`INSERT OR IGNORE INTO community_events
        (id,title,category,start,location,description,capacity) VALUES (?,?,?,?,?,?,?)`)
        .run(event.id, event.title, event.category, start, event.location, event.description, event.capacity).changes)
      broadcast(event.id)
    })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/events/:id/attendance', async c => {
    const data = await readJson(c, z.strictObject({ checkedIn: z.int().nonnegative().nullable(), version }))
    current(c, true)
    const id = c.req.param('id')
    write(db, () => {
      const { registrations, verifiedPeople } = eventTotals(db, id)
      if ((data.checkedIn ?? 0) > registrations) throw new UserError('签到人数不能超过报名人数。')
      if ((data.checkedIn ?? 0) < verifiedPeople) throw new UserError('签到总数不能低于已核销人数。')
      requireChange(db.prepare(`UPDATE community_events SET checkedIn=?,version=version+1
        WHERE id=? AND start<=? AND version=?`).run(data.checkedIn, id, Date.now(), data.version).changes)
      broadcast(id, true)
    })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/requests/:id/status', async c => {
    const input = await readJson(c, z.strictObject({ status: z.enum(['跟进中', '已办结']), version }))
    updateTicket(services, current(c, true), c.req.param('id'), input.version, { status: input.status })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/requests/:id/reply', async c => {
    const input = await readJson(c, z.strictObject({ text: z.string().trim().min(1).max(2000), version, confirmed: z.literal(true) }))
    return c.json(sendReply(services, current(c, true), c.req.param('id'), input.version, input.text))
  })
  return {
    context(run) {
      if (!enabled()) return empty
      const isOps = run.scope === 'ops' && run.agent.id === 'agent:ops' && run.requester.role === 'admin'
      const tools: ToolSpec[] = []
      if (isOps) {
        const draftSchema = z.strictObject({ id: z.string(), version: z.int().positive(), draft: z.string().trim().min(1).max(2000) })
        tools.push({
          name: 'community_draft',
          description: '保存回复草稿到服务工作台。',
          parameters: z.toJSONSchema(draftSchema),
          async execute(input, signal) {
            signal.throwIfAborted()
            const account = services.users().find(item => item.id === run.requester.id)
            if (!account || account.role !== 'admin') throw new UserError('社群访问权限已变化。', 403)
            const parsed = draftSchema.safeParse(input)
            if (!parsed.success) throw new UserError('请检查工具参数。')
            updateTicket(services, account, parsed.data.id, parsed.data.version, { draft: parsed.data.draft })
            return JSON.stringify({ saved: true, status: '等待顾问审阅，尚未发送' })
          },
        })
      }
      return { instructions: '', tools }
    },
    assistantDefaults: user => enabled() ? assistants.defaults(user) : undefined,
    recordUsage: run => { if (enabled()) recordUsage(db, run) },
    close: () => { closed = true },
  }
}

export const attachment: Attachment = { id: 'ticket', name: '票根.pdf', size: 200, mime: 'application/pdf' }
export function fixture(community = true) {
  const db = new DatabaseSync(':memory:')
  const users: User[] = [
    { id: 'an', name: '安然', role: 'user', email: 'user1@example.test' },
    { id: 'xia', name: '小夏', role: 'user', email: 'user2@example.test' },
    { id: 'lin', name: '林顾问', role: 'admin', email: 'admin@example.test' },
    { id: 'wu', name: '吴顾问', role: 'admin', email: 'advisor@example.test' },
  ]
  const getUser = (id: string) => users.find(user => user.id === id)!
  const app = new TestApp()
  app.use('*', async (c, next) => {
    c.set('user', getUser(c.req.header('account') ?? 'an'))
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({ error: error.message }, { status: error.status })
    throw error
  })
  const changes: string[] = []
  const sent = new Map<string, { roomId: string; from: string; draft: Draft }>()
  const services = {
    db, users: () => users, dir: '', community, notify: (id: string) => changes.push(id),
    chat: {
      main: (user: User) => 'main:' + user.id,
      valid: () => true,
      direct: (user: User, peer: string) => [user.id, peer].sort().join('-'),
      send(user: User, roomId: string, draft: Draft) {
        sent.set(draft.clientMessageId, { from: user.id, roomId, draft })
        return { id: draft.clientMessageId } as Message
      },
    },
    files: {
      context: () => ({ instructions: '', tools: [] }),
      verify(user: User, files: Attachment[]) {
        if (user.id !== 'an' || files.some(file => file.id !== attachment.id)) throw new UserError('无权限', 403)
        return files.map(() => attachment)
      },
    },
  } as unknown as Services
  services.personal = mountTestPersonal(app, services)
  const module = mountTestCommunity(app, services)
  services.communityModule = module
  function context(user: string, scope: Run['scope'], agentId = scope === 'ops' ? 'agent:ops' : 'agent:' + user) {
    return module.context({ requester: { ...getUser(user) }, scope, agent: { id: agentId, kind: 'agent', name: 'Vivian' } } as Run)
  }
  function request(user: string, path = '', body?: unknown) {
    const init = body === undefined ? {} : jsonPost(body)
    return app.request('/api/community' + path, { ...init, headers: { ...init.headers, account: user } })
  }
  return { db, app, services, module, getUser, context, request, changes, sent }
}
