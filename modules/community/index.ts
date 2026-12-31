import { z } from 'zod'
import type { Context } from 'hono'
import { UserError, type App, type AppEnv, type Community, type Services } from '../../packages/contracts/server.ts'
import type { ServicesPage, Workspace } from './model.ts'
import { initialize, memberFor, person, requireChange, reserve, upcoming, visibleEntries, write } from './database.ts'
import { handoffSchema, sendReply, submit, tickets, updateTicket } from './requests.ts'
import { attendanceReport, requestSummary } from './report.ts'
import { memberEvents, mountEvents } from './events.ts'
import { eventTotals } from './eventReport.ts'
import { agentContext } from './context.ts'
import { assistantTemplates, saveTemplate, templateSchema } from './assistants.ts'
import { recordUsage, usageReport, usageTrends } from './usage.ts'
import { mountPolls } from './poll-service.ts'
import { mountAppointments } from './appointment-service.ts'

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

async function read<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) throw new UserError('提交内容不完整或格式有误，请检查后重试。')
  return parsed.data
}

export function createCommunity(app: App, services: Services): Community {
  const { db, notify } = services
  let closed = false
  const enabled = () => services.community && !closed
  const empty = { instructions: '', tools: [] }
  if (!services.community) return { context: () => empty, close() {} }
  initialize(db)
  const assistants = assistantTemplates(db)

  function current(c: Context<AppEnv>, admin = false) {
    if (!enabled()) throw new UserError('社群服务已停用。', 404)
    const identity = c.get('user')
    const user = services.users().find(item => item.id === identity?.id)
    if (!user) throw new UserError('请重新登录。', 401)
    if (admin && (identity.role !== 'admin' || user.role !== 'admin')) throw new UserError('仅管理员可访问。', 403)
    return user
  }
  const closePolls = mountPolls(app, services, current, read)
  const appointments = mountAppointments(app, services, current, read)
  function broadcast(key: string, adminOnly = false) {
    for (const user of services.users()) {
      if (!adminOnly || user.role === 'admin') notify(user.id, 'community', key)
    }
  }
  mountEvents(app, services, { current, read, broadcast })
  app.get('/api/community', c => {
    const user = current(c)
    const member = memberFor(db, user, services.users())
    const page = { member, ...memberEvents(db, user.id), tickets: tickets(services, user, false),
      entries: visibleEntries(db, 'private', member.groupName) } satisfies ServicesPage
    return c.json({ ...page, appointments: appointments(user) })
  })
  app.post('/api/community/events/:id/book', async c => {
    const data = await read(c, z.strictObject({ seats: z.int().min(0).max(4), version }))
    const user = current(c)
    write(db, () => reserve(services, user, c.req.param('id'), data.seats, data.version))
    return c.json({ ok: true })
  })
  app.post('/api/community/requests', async c => {
    const data = await read(c, handoffSchema)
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
    const template = await read(c, templateSchema)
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
    const input = await read(c, z.strictObject({ groupName: z.string().trim().min(1).max(40), advisorId: z.string(), version }))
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
    const entry = await read(c, entrySchema)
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
    const event = await read(c, eventSchema)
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
    const data = await read(c, z.strictObject({ checkedIn: z.int().nonnegative().nullable(), version }))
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
    const input = await read(c, z.strictObject({ status: z.enum(['跟进中', '已办结']), version }))
    updateTicket(services, current(c, true), c.req.param('id'), input.version, { status: input.status })
    return c.json({ ok: true })
  })
  app.post('/api/community/admin/requests/:id/reply', async c => {
    const input = await read(c, z.strictObject({ text: z.string().trim().min(1).max(2000), version, confirmed: z.literal(true) }))
    return c.json(sendReply(services, current(c, true), c.req.param('id'), input.version, input.text))
  })
  return {
    context: run => enabled() ? agentContext(services, run, enabled) : empty,
    assistantDefaults: user => enabled() ? assistants.defaults(user) : undefined,
    recordUsage: run => { if (enabled()) recordUsage(db, run) },
    close: () => { closed = true; closePolls() },
  }
}
