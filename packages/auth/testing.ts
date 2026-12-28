import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { User } from '../contracts/index.ts'
import { UserError, type AppEnv, type Base } from '../contracts/server.ts'
import { createAuth, createNotify, mountRealtime } from './index.ts'

export async function testServer(path = ':memory:') {
  const app = new Hono<AppEnv>()
  app.onError(error => {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status })
    throw error
  })
  const db = new DatabaseSync(path)
  try {
    const base: Base = { db, notify: createNotify(db), dir: '', community: false, users: () => [] }
    const auth = await createAuth(app, base)
    base.users = auth.users
    app.use('/api/*', auth.authenticate)
    mountRealtime(app, base)
    app.get('/api/admin', c => {
      if (c.get('user').role !== 'admin') throw new UserError('仅限管理员', 403)
      return c.json(c.get('user'))
    })
    async function login(email = 'user1@example.test', origin = 'http://localhost:4310', password = '123qwe') {
      const res = await app.request('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json', origin },
        body: JSON.stringify({ email, password, role: 'admin', id: 'forged' }),
      })
      if (!res.ok) throw new Error('Login failed: ' + res.status + ' ' + await res.text())
      const cookie = res.headers.getSetCookie()[0]
      const { user, token } = await res.json() as { user: User; token: string }
      return { user, token, cookie, headers: { authorization: 'Bearer ' + token } }
    }
    return {
      app, db, auth, login, notify: base.notify,
      close() {
        auth.close()
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
