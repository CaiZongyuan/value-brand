import { createHash, randomUUID } from 'node:crypto'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import {
  appointmentAdminPath, appointmentIntent, appointmentPath, appointmentReview, appointmentSettings, appointmentSubmission,
  appointmentToolName, type AppointmentAdmin, type AppointmentCommand, type AppointmentPage, type AppointmentPublication,
  type AppointmentReceipt, type AppointmentRecord, type AppointmentSettings,
} from '../../packages/contracts/appointment.ts'
import type { User } from '../../packages/contracts/index.ts'
import { UserError, type App, type AppEnv, type Services } from '../../packages/contracts/server.ts'
import { registeredDevice } from '../../packages/devices/registry.ts'
import { membership, person, requireChange, write } from './database.ts'

type Grant = { memberId: string; coachId: string; grantId: string; version: number }
type Row = Pick<AppointmentRecord, 'id' | 'start' | 'version' | 'contentVersion' | 'status'> & Omit<Grant, 'version'>
type Review = z.infer<typeof appointmentReview>
const denied = () => new UserError('账号授权已失效', 403)
const conflict = () => new UserError('内容已更新，请重新查看后再提交。', 409)

function fingerprint({ source, command }: Review) {
  return createHash('sha256').update(JSON.stringify({ source, command })).digest('hex')
}

export function mountAppointments(app: App, services: Services, current: (c: Context<AppEnv>, admin?: boolean) => User,
  read: <T>(c: Context<AppEnv>, schema: z.ZodType<T>) => Promise<T>) {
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

  function actor(c: Context<AppEnv>, admin = false) {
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
    const { memberId, coachId, version } = input
    if (!users.some(u => u.role === 'user' && u.id === memberId) || coachId === memberId ||
        (coachId !== null && !users.some(u => u.id === coachId))) throw denied()
    const previous = db.prepare('SELECT * FROM community_appointment_grants WHERE memberId=?').get(memberId) as Grant | undefined
    if ((previous?.version ?? 0) !== version) throw conflict()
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
      .all(user.id, user.id) as Row[]
    const now = Date.now()
    function action(grant: Grant, counterpart: string, start: number, row?: Row): AppointmentCommand {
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
      const { id, start, version, status, contentVersion } = row
      result.records.push({ id, start, version, status, contentVersion, role: member ? 'member' : 'coach', counterpart })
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
    // The device journal is created lazily on the first device run.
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

  const limit = bodyLimit({ maxSize: 8192 })
  app.get(appointmentAdminPath, c => {
    actor(c, true)
    return c.json(adminPage())
  })
  app.post(appointmentAdminPath, limit, async c => {
    const input = await read(c, appointmentSettings)
    write(db, () => {
      actor(c, true)
      configure(input)
    })
    return c.json({ ok: true })
  })
  app.get(appointmentPath, c => c.json(page(actor(c).user)))
  app.post(appointmentPath + '/prepare', limit, async c => {
    const review = await read(c, appointmentReview)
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
  app.post(appointmentPath, limit, async c => {
    const { requestId, source, command } = await read(c, appointmentSubmission)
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
