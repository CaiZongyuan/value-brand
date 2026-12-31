import { bodyLimit } from 'hono/body-limit'
import { UserError, type App, type Services } from '../../contracts/server.ts'
import { command, creation, path } from './contract.ts'
import { WatchStore } from './store.ts'
import { createWorker } from './worker.ts'

export function mountWatches(app: App, services: Services): { start(): void; close(): void } {
  const store = new WatchStore(services)
  const worker = createWorker(store)
  const limit = bodyLimit({ maxSize: 4096, onError: () => { throw new UserError('查价请求过大', 413) } })

  app.get(path, c => c.json(store.list(c.get('user').id)))
  app.post(path, limit, async c => {
    const input = creation.safeParse(await c.req.json().catch(() => null))
    if (!input.success) throw new UserError('请核对查价条件和授权')
    const { requestId, authorize, ...config } = input.data
    const user = c.get('user')
    const watch = store.transaction(() => {
      store.requireSession(user.id, c.get('authSession').id)
      return store.create(user, requestId, config)
    })
    worker.changed(watch)
    return c.json(watch)
  })
  app.post(`${path}/:id`, limit, async c => {
    const input = command.safeParse(await c.req.json().catch(() => null))
    if (!input.success) throw new UserError('请核对查价操作')
    const owner = c.get('user').id
    const watch = store.transaction(() => {
      store.requireSession(owner, c.get('authSession').id)
      return store.change(owner, c.req.param('id'), input.data)
    })
    worker.changed(watch)
    return c.json(watch)
  })
  return { start: worker.start, close: worker.close }
}
