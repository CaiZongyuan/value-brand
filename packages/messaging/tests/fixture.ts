import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Conversation, Message, User } from '../../contracts/index.ts'
import { UserError, type AppEnv, type Run, type Services } from '../../contracts/server.ts'
import { createChat } from '../index.ts'

export function fixture(db = new DatabaseSync(':memory:')) {
  const app = new Hono<AppEnv>()
  const users: User[] = ['alice', 'bob', 'admin'].map(id => ({
    id, email: id + '@example.test', name: id, role: id === 'admin' ? 'admin' : 'user',
  }))
  const [alice, bob, admin] = users
  const calls: Run[] = []
  const controls: {
    partial: (text: string) => void
    signal: AbortSignal
    finish: (text: string) => void
    fail: (error: unknown) => void
  }[] = []
  db.exec('CREATE TABLE IF NOT EXISTS changes (userId TEXT, kind TEXT, key TEXT)')
  const services: Services = {
    db, users: () => users, dir: '', community: true,
    notify: (id, kind, key) => { db.prepare('INSERT INTO changes VALUES (?,?,?)').run(id, kind, key) },
    personal: {
      profile: () => ({ assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false }),
      context: () => ({ instructions: '', tools: [] }), observe() {}, start() {}, close() {},
    },
    files: {
      verify: (_, files) => files.map(file => {
        if (file.id !== 'owned') throw new UserError('附件不可用', 403)
        return { ...file, name: 'gallery.txt' }
      }),
      context: () => ({ instructions: '', tools: [] }), close() {},
    },
    respond: async run => {
      calls.push(run)
      return '回复 ' + run.source.text
    },
    get chat() { return chat },
  }
  function hold() {
    services.respond = (run, partial, signal) => new Promise<string>((finish, fail) => {
      calls.push(run)
      controls.push({ partial, signal, finish, fail })
    })
  }
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user') ?? alice.id
    const user = users.find(user => user.id === id)
    if (!user) throw new UserError('未登录', 401)
    c.set('user', user)
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({ error: error.message }, error.status as ContentfulStatusCode)
    throw error
  })
  const chat = createChat(app, services)
  chat.pump()

  async function request<T>(user: User, path: string, input?: unknown, status = 200): Promise<T> {
    const response = await app.request('/api/' + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { 'x-user': user.id, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = response.status === 204 ? undefined : await response.json()
    if (response.status !== status) throw new Error([path, response.status, JSON.stringify(data)].join(' '))
    return data as T
  }
  const create = (input: unknown, user = alice) => request<Conversation>(user, 'conversations', input)
  const messages = (id: string, user = alice, query = '') => request<Message[]>(user, 'conversations/' + id + '/messages' + query)
  const rooms = (user = alice) => request<Conversation[]>(user, 'conversations')
  const invites = (user: User, all = false) => request<{
    id: string; participantId: string; inviterId: string; onBehalfOf: string | null; status: string
  }[]>(user, all ? 'invitations?all=1' : 'invitations')
  async function decide(user: User, participantId: string, accept = true) {
    const invitation = (await invites(user)).find(i => i.participantId === participantId)!
    await request(user, 'invitations/' + invitation.id, { accept })
    return invitation.id
  }
  return { app, services, db, chat, users, alice, bob, admin, hold, controls, calls, request, create, messages, rooms, invites, decide }
}
