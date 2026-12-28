import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { jsonPost, type Attachment, type Draft, type Message, type User } from '../../../packages/contracts/index.ts'
import { UserError, type AppEnv, type Run, type Services } from '../../../packages/contracts/server.ts'
import { createPersonal } from '../../../packages/personal/index.ts'
import { createCommunity } from '../index.ts'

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
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('user', getUser(c.req.header('account') ?? 'an'))
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({ error: error.message }, { status: error.status as 400 })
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
  services.personal = createPersonal(app, services)
  const module = createCommunity(app, services)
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
