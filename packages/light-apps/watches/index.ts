import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import { UserError, type App, type AppEnv, type Services } from '../../contracts/server.ts'
import { client, command, creation, devicePath, lease, path, receipt } from './contract.ts'
import { begin, claim, finish } from './execution.ts'
import { WatchStore } from './store.ts'
import { createWorker } from './worker.ts'

async function body<T>(c: Context<AppEnv>, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) throw new UserError('请核对查价条件、操作和授权')
  return parsed.data
}

export function mountWatches(app: App, services: Services): { start(): void; close(): void } {
  const store = new WatchStore(services)
  const worker = createWorker(store)
  const limit = bodyLimit({ maxSize: 4096, onError: () => { throw new UserError('查价请求过大', 413) } })

  function transact<T>(c: Context<AppEnv>, run: (owner: string, session: string) => T) {
    const owner = c.get('user').id
    const session = c.get('authSession').id
    const value = store.transaction(() => {
      store.requireSession(owner, session)
      return run(owner, session)
    })
    worker.changed()
    return value
  }

  app.get(path, c => c.json(transact(c, owner => store.list(owner))))
  app.get(devicePath, c => c.json({ devices: transact(c, store.devices.list) }))
  app.post(devicePath + '/claim', limit, async c => {
    const { deviceId } = await body(c, client)
    const job = transact(c, (owner, session) => claim(store, owner, session, deviceId))
    return c.json({ job })
  })
  app.post(devicePath + '/begin', limit, async c => {
    const input = await body(c, lease)
    return c.json(transact(c, (owner, session) => begin(store, owner, session, input)))
  })
  app.post(devicePath + '/result', limit, async c => {
    const input = await body(c, receipt)
    transact(c, (owner, session) => finish(store, owner, session, input))
    return c.json({ ok: true })
  })
  app.post(devicePath + '/disable', limit, async c => {
    const { deviceId } = await body(c, client)
    transact(c, (owner, session) => {
      store.devices.disable(owner, session, deviceId)
      store.list(owner)
    })
    return c.json({ ok: true })
  })
  app.post(path, limit, async c => {
    const { requestId, authorize, device, ...config } = await body(c, creation)
    const watch = transact(c, (_, session) => store.create(c.get('user'), session, requestId, config, device))
    return c.json(watch)
  })
  app.post(`${path}/:id`, limit, async c => {
    const input = await body(c, command)
    return c.json(transact(c, (owner, session) => store.change(owner, session, c.req.param('id'), input)))
  })
  return { start: worker.start, close: worker.close }
}
