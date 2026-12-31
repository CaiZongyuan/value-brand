import type { DatabaseSync } from 'node:sqlite'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { communityGrant, communityPair, grantAction, ticketLease, ticketReceipt } from '../contracts/community-device.ts'
import { type App, type AppEnv, UserError } from '../contracts/server.ts'
import type { createCommunityQueue } from './community-queue.ts'

type Queue = NonNullable<ReturnType<typeof createCommunityQueue>>
const queues = new WeakMap<DatabaseSync, Queue>()
const limit = bodyLimit({ maxSize: 4096, onError: () => { throw new UserError('请求过大。', 413) } })

async function body<T>(c: Context<AppEnv>, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) throw new UserError('请检查社群设备参数。')
  return parsed.data
}

// These four endpoints precede personal session auth. The chat queue owns the live authorization checks.
export function mountCommunityDeviceRoutes(app: App, db: DatabaseSync) {
  function queue() {
    const current = queues.get(db)
    if (!current?.store.services.community) throw new UserError('社群设备服务已停用。', 404)
    return current
  }
  app.post('/api/community-device/pair', limit, async c => {
    const input = await body(c, communityPair)
    const { store, registry } = queue()
    return c.json(store.write(() => registry.pair(input)))
  })
  app.post('/api/community-device/claim', limit, async c => {
    await body(c, z.strictObject({}))
    const { store, registry, claim } = queue()
    return c.json(store.write(() => ({ job: claim(registry.authenticate(c.req.header('Authorization'))) })))
  })
  app.post('/api/community-device/ping', limit, async c => {
    const input = await body(c, ticketLease)
    const { store, registry, ping } = queue()
    return c.json(store.write(() => ping(registry.authenticate(c.req.header('Authorization')), input)))
  })
  app.post('/api/community-device/receipt', limit, async c => {
    const input = await body(c, ticketReceipt)
    const { store, registry, receipt } = queue()
    return c.json(store.write(() => receipt(registry.authenticate(c.req.header('Authorization'), true), input)))
  })
}

export function mountCommunityDeviceAdmin(app: App, queue: Queue) {
  const { store, registry } = queue
  queues.set(store.db, queue)
  function admin(c: Context<AppEnv>) {
    const actor = c.get('user')
    if (!store.services.community || actor?.role !== 'admin' || store.user(actor.id).role !== 'admin') {
      throw new UserError('仅社群管理员可操作。', 403)
    }
    return actor.id
  }
  app.get('/api/community/admin/devices', c => {
    admin(c)
    return c.json(queue.overview())
  })
  app.post('/api/community/admin/devices', limit, async c => {
    const grant = await body(c, communityGrant)
    return c.json(store.write(() => registry.register(admin(c), grant)))
  })
  app.post('/api/community/admin/devices/:id', limit, async c => {
    const input = await body(c, grantAction)
    const id = c.req.param('id')
    store.write(() => {
      admin(c)
      registry.change(id, input)
      queue.invalidate(id)
    })
    return c.json({ ok: true })
  })
  return () => {
    queues.delete(store.db)
    queue.close()
  }
}
