import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Message, Participant, User } from '../../contracts/index.ts'
import { UserError, type AppEnv, type Services } from '../../contracts/server.ts'
import { createPersonal } from '../index.ts'

export const alice: User = { id: 'alice', name: '小雨', email: 'alice@example.test', role: 'user' }
export const admin: User = { id: 'admin', name: '管理员', email: 'admin@example.test', role: 'admin' }

export function host(db = new DatabaseSync(':memory:')) {
  const app = new Hono<AppEnv>()
  const events: string[] = []
  const messages = new Map<string, Message>()
  const users = [alice, admin]
  app.use('*', async (c, next) => {
    c.set('user', c.req.header('x-user') === 'admin' ? admin : alice)
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({ error: error.message }, error.status as 400)
    throw error
  })
  const services: Services = {
    db, notify: (owner, kind, key) => events.push([owner, kind, key].join(':')),
    dir: '.', community: false, users: () => users, respond: async () => '来自模型的结果',
    chat: {
      groupReaders: () => new Map(),
      main: user => 'main:' + user.id, valid: () => true,
      direct: () => { throw new Error() }, send: () => { throw new Error() }, pump() {}, close() {},
      post(roomId: string, sender: Participant, text: string, key: string) {
        const message: Message = {
          id: 'sent:' + key, sender, text, conversationId: roomId, status: 'sent', mentions: [],
          seq: messages.size + 1, version: 1, createdAt: Date.now(),
        }
        if (!messages.has(key)) messages.set(key, message)
        return messages.get(key)!
      },
    },
    files: { context: () => ({ instructions: '', tools: [] }), verify: (_, files) => files, close() {} },
    personal: undefined!,
  }
  const personal = createPersonal(app, services)
  services.personal = personal
  return { app, services, personal, db, events, messages, users }
}

export default host().app
