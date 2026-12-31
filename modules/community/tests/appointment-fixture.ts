import { Hono } from 'hono'
import { appointmentAdminPath, appointmentPath, type AppointmentPage, type AppointmentSettings } from '../../../packages/contracts/appointment.ts'
import { jsonPost, type Api } from '../../../packages/contracts/index.ts'
import type { AppEnv } from '../../../packages/contracts/server.ts'
import { fixture } from './fixture.ts'

export function appointmentFixture() {
  const env = fixture()
  const { db } = env
  const app = new Hono<AppEnv>()
  const expiresAt = new Date(Date.now() + 86_400_000)
  db.exec('CREATE TABLE auth_session(id TEXT PRIMARY KEY,userId TEXT,expiresAt TEXT)')
  for (const user of env.services.users()) {
    db.prepare('INSERT INTO auth_session VALUES (?,?,?)').run(user.id, user.id, expiresAt.toISOString())
  }
  app.use('*', async (c, next) => {
    c.set('authSession', { id: c.req.header('session') ?? c.req.header('account')!, expiresAt })
    await next()
  })
  app.route('/', env.app)
  function api(account: string, session = account): Api {
    return async (path, init) => {
      const result = await app.request(path, { ...init, headers: { ...init?.headers, account, session } })
      const data = await result.json()
      if (!result.ok) throw Object.assign(new Error(data.error), { status: result.status })
      return data
    }
  }
  const admin = (input: AppointmentSettings) => api('lin')(appointmentAdminPath, jsonPost(input))
  const page = (account: string) => api(account)<AppointmentPage>(appointmentPath)
  const start = Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000
  async function open() {
    await admin({ action: 'assign', memberId: 'an', coachId: 'xia', version: 0 })
    await admin({ action: 'publish', contentVersion: 0, start })
  }
  return { ...env, app, api, admin, page, start, open }
}
