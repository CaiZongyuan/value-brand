import { getSessionCookie } from 'better-auth/cookies'
import type { Context, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import type { User } from '../contracts/index.ts'
import { UserError, type App, type AppEnv, type Base } from '../contracts/server.ts'
import { initMembership } from '../membership/store.ts'
import { openAccounts } from './accounts.ts'
import { mountMemberInvitations } from './invitations.ts'
import { createDispatcher } from './outbox.ts'

export { createNotify, mountRealtime } from './sync.ts'

declare module 'hono' {
  interface ContextVariableMap {
    authSession: { id: string; expiresAt: Date }
    realtimeEvents: ReturnType<typeof createDispatcher>['subscribe']
  }
}

const credentials = z.object({ email: z.string().trim(), password: z.string() })

function publicUser({ id, email, name, role }: { id: string; email: string; name: string; role?: string }): User {
  return { id, email, name, role: role === 'admin' ? 'admin' : 'user' }
}

function sessionHeaders(request: Request) {
  const headers = new Headers(request.headers)
  // A stale or malformed Bearer must never fall back to another account's cookie.
  if (headers.has('authorization')) headers.delete('cookie')
  return headers
}

function copyCookies(c: Context<AppEnv>, headers: Headers) {
  for (const value of headers.getSetCookie()) c.header('Set-Cookie', value, { append: true })
}

export async function createAuth(app: App, base: Base) {
  const { auth, context, users } = await openAccounts(base.db)
  initMembership(base.db)
  const { start, close, subscribe, disconnect } = createDispatcher(base.db)

  app.post('/api/login', async c => {
    const body = credentials.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('请输入邮箱和密码')
    const headers = new Headers(c.req.raw.headers)
    headers.set('content-type', 'application/json')
    headers.delete('content-length')
    headers.delete('cookie')
    headers.delete('authorization')
    const response = await auth.handler(new Request(new URL('/api/auth/sign-in/email', c.req.url), {
      method: 'POST', headers, body: JSON.stringify(body.data),
    }))
    if (!response.ok) {
      if (response.status === 429) throw new UserError('登录过于频繁，请稍后再试', 429)
      if (response.status === 403) throw new UserError('当前来源无法登录', 403)
      if (response.status >= 500) throw new UserError('登录服务暂时不可用', 503)
      throw new UserError('邮箱或密码错误', 401)
    }
    const { user, token } = await response.json()
    copyCookies(c, response.headers)
    c.header('Cache-Control', 'no-store')
    return c.json({ user: publicUser(user), token })
  })

  async function expectedSession(c: Context<AppEnv>, headers: Headers) {
    const current = await auth.api.getSession({ headers, query: { disableRefresh: true } })
    const expected = c.req.header('X-Expected-User')
    if (current && expected && expected !== current.user.id) throw new UserError('当前账号已变更，请重新登录', 401)
    return current
  }

  app.on('POST', ['/api/logout', '/api/auth/sign-out'], async c => {
    const headers = sessionHeaders(c.req.raw)
    headers.delete('content-length')
    headers.delete('content-type')
    const current = await expectedSession(c, headers)
    const response = await auth.handler(new Request(new URL('/api/auth/sign-out', c.req.url), {
      method: 'POST', headers,
    }))
    if (!response.ok) throw new UserError('退出登录失败', response.status)
    // Better Auth clears the cookie even if its adapter reports a failed delete.
    if (current && base.db.prepare('SELECT 1 FROM auth_session WHERE id = ?').get(current.session.id)) {
      throw new UserError('会话撤销失败，请重试', 503)
    }
    if (current) disconnect(current.session.id)
    const cookie = getSessionCookie(c.req.raw)
    if (!cookie || !headers.has('authorization') || cookie.split('.')[0] === current?.session.token) {
      copyCookies(c, response.headers)
    }
    return c.json({ success: true })
  })

  // Only expose the session endpoints used by the clients.
  app.on(['GET', 'POST'], '/api/auth/*', async c => {
    if (!['/api/auth/sign-in/email', '/api/auth/get-session'].includes(c.req.path)) return c.notFound()
    const headers = sessionHeaders(c.req.raw)
    if (c.req.path === '/api/auth/get-session' && c.req.header('X-Expected-User')) await expectedSession(c, headers)
    return auth.handler(new Request(c.req.raw, { headers }))
  })

  const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
    const headers = sessionHeaders(c.req.raw)
    // Better Auth may extend the login and issue a cookie as part of getSession.
    if (c.req.header('X-Expected-User') && !await expectedSession(c, headers)) throw new UserError('请重新登录', 401)
    const result = await auth.api.getSession({ headers, returnHeaders: true })
    if (!headers.has('authorization')) copyCookies(c, result.headers)
    if (!result.response) throw new UserError('请重新登录', 401)
    const { user, session } = result.response
    c.set('user', publicUser(user))
    c.set('authSession', { id: session.id, expiresAt: session.expiresAt })
    c.set('realtimeEvents', subscribe)
    await next()
  }

  mountMemberInvitations(app, base.db, context, authenticate)
  return { users, authenticate, start, close }
}
