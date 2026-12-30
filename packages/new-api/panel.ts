import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { ChannelManager, GatewayModel, NewApiChannel, NewApiStatus } from '../contracts/new-api.ts'
import { type App, type AppEnv, type Services, UserError } from '../contracts/server.ts'
import type { Accounts } from '../model-gateway/accounts.ts'
import { discoverModels, gatewayCatalog } from '../model-gateway/discovery.ts'
import { channelEditSchema, createChannelManager, upstreamQuery } from './channels.ts'
import { gatewayOrigin } from './index.ts'
import { newApiPrices, priceChange } from './pricing.ts'

const intervalSeconds = 60
const settings = z.strictObject({ autoSync: z.boolean().optional(), defaultModel: z.string().min(1).max(256).optional() })
const path = '/api/admin/new-api'

function consoleUrl() {
  const url = URL.parse(process.env.NEW_API_CONSOLE_URL?.trim() ?? '')
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  if (url.pathname === '/') url.pathname = '/console/channel'
  return url.href
}

async function priceList(origin: string, signal: AbortSignal) {
  const response = await fetch(origin + '/api/pricing', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: 'error',
  })
  if (!response.ok || !response.body) throw new Error('Catalog unavailable')
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 8 * 1024 * 1024) throw new Error('Catalog too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function mountNewApi(app: App, services: Services, accounts: Accounts) {
  const origin = gatewayOrigin()
  if (!origin) return
  const token = process.env.NEW_API_CHANNEL_TOKEN?.trim()
  const manager = token ? createChannelManager(services.db, origin, token) : undefined
  return mountCatalog(app, services, accounts, origin, manager)
}

export function mountCatalog(app: App, services: Pick<Services, 'db' | 'notify' | 'users'>, accounts: Accounts,
  origin: string, manager?: ChannelManager) {
  const { db } = services
  const shutdown = new AbortController()
  const { signal } = shutdown
  const url = consoleUrl()
  const priceToken = process.env.NEW_API_PRICING_TOKEN?.trim()
  const prices = manager && priceToken ? newApiPrices(origin, priceToken) : undefined
  const initial = process.env.NEW_API_AUTO_SYNC?.trim() || (manager ? '1' : '0')
  db.exec(`CREATE TABLE IF NOT EXISTS new_api_catalog (
    origin TEXT PRIMARY KEY, autoSync INTEGER NOT NULL, preferred TEXT, models TEXT, syncedAt INTEGER
  )`)
  db.prepare('INSERT OR IGNORE INTO new_api_catalog(origin,autoSync) VALUES(?,?)').run(origin, Number(initial === '1'))
  const row = db.prepare('SELECT * FROM new_api_catalog WHERE origin=?').get(origin)!
  let autoSync = !!row.autoSync
  let preferred = row.preferred as string | null
  let lastSyncAt = row.syncedAt as number | null
  let discovered: GatewayModel[] | undefined
  let channels: NewApiChannel[] | undefined
  let error: string | null = null
  let timer: NodeJS.Timeout | undefined
  let started = false
  let queue = Promise.resolve()
  let syncing: Promise<void> | undefined

  if (row.models) {
    try {
      const models: GatewayModel[] = JSON.parse(String(row.models))
      accounts.replaceGatewayCatalog(gatewayCatalog(models, preferred).catalog)
      discovered = models
    } catch {
      error = '上次保存的模型目录不可用，请重新同步。'
    }
  }

  function serialized<T>(job: () => Promise<T>) {
    const next = queue.then(() => {
      signal.throwIfAborted()
      return job()
    })
    queue = next.then(() => {}, () => {})
    return next
  }

  function authorize(c: Context<AppEnv>) {
    signal.throwIfAborted()
    const user = c.get('user')
    accounts.admin(user)
    const session = c.get('authSession')
    if (session && !db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
      .get(session.id, user.id, new Date().toISOString())) throw new UserError('请重新登录', 401)
  }

  function status(c: Context<AppEnv>): NewApiStatus {
    authorize(c)
    const models = accounts.catalog().models.map(model => model.id)
    return { consoleUrl: url, channels: channels ?? [], canManage: !!manager, canPrice: !!prices, autoSync,
      intervalSeconds, lastSyncAt, error, models, defaultModel: models[0] ?? null }
  }

  function commit(models: GatewayModel[], selected: string | null, enabled: boolean, time: number | null, refreshAdmin = false) {
    const next = gatewayCatalog(models, selected).catalog
    const changed = JSON.stringify(accounts.catalog().models) !== JSON.stringify(next.models)
    const report = enabled !== autoSync || error || refreshAdmin || JSON.stringify(models) !== JSON.stringify(discovered)
    db.exec('SAVEPOINT catalog_refresh')
    try {
      db.prepare(`UPDATE new_api_catalog SET autoSync=?,preferred=?,models=?,syncedAt=? WHERE origin=?`)
        .run(Number(enabled), selected, JSON.stringify(models), time, origin)
      if (changed || report) {
        for (const user of services.users()) {
          if (changed || user.role === 'admin') services.notify(user.id, 'agent', 'settings')
        }
      }
      db.exec('RELEASE catalog_refresh')
    } catch (reason) {
      db.exec('ROLLBACK TO catalog_refresh; RELEASE catalog_refresh')
      throw reason
    }
    accounts.replaceGatewayCatalog(next)
    preferred = selected
    autoSync = enabled
    lastSyncAt = time
    discovered = models
  }

  async function refresh() {
    try {
      const listed = await manager?.list()
      signal.throwIfAborted()
      const [pricing, unit] = await Promise.all([priceList(origin, signal), accounts.quotaPerUnit()])
      signal.throwIfAborted()
      const models = discoverModels(pricing, listed, unit)
      const changed = JSON.stringify(channels) !== JSON.stringify(listed)
      commit(models, preferred, autoSync, Date.now(), changed)
      channels = listed
      error = null
    } catch {
      if (signal.aborted) return
      const first = !error
      error = '同步失败，请检查 New API、渠道权限和模型配置。'
      if (first) notifyAdmins()
    }
  }

  function notifyAdmins() {
    for (const user of services.users()) if (user.role === 'admin') services.notify(user.id, 'agent', 'new-api')
  }

  function sync() {
    syncing ??= serialized(refresh).finally(() => { syncing = undefined })
    return syncing
  }

  function schedule() {
    clearTimeout(timer)
    if (!started || !autoSync || signal.aborted) return
    timer = setTimeout(() => {
      void sync().catch(() => {}).finally(schedule)
    }, intervalSeconds * 1000).unref()
  }

  app.use(path + '/*', bodyLimit({ maxSize: 64 * 1024 }))
  app.get(path, async c => {
    authorize(c)
    if (!channels && manager) {
      if (autoSync) await sync()
      else await serialized(async () => {
        authorize(c)
        try { channels = await manager.list() } catch { error = '渠道列表暂不可用，请检查网关。' }
      })
    }
    return c.json(status(c))
  })
  app.post(path + '/sync', async c => {
    authorize(c)
    await sync()
    return c.json(status(c))
  })
  app.post(path + '/upstream-models', async c => {
    authorize(c)
    if (!manager?.upstreamModels) throw new UserError('尚未配置渠道管理权限。', 403)
    const input = upstreamQuery.safeParse(await c.req.json().catch(() => null))
    if (!input.success) throw new UserError('请核对渠道地址和密钥。')
    const models = await manager.upstreamModels(input.data, () => authorize(c))
    authorize(c)
    c.header('Cache-Control', 'no-store')
    return c.json({ models })
  })
  function checkModel(model: string) {
    if (Object.hasOwn(Object.prototype, model) || !accounts.catalog().models.some(item => item.id === model)) {
      throw new UserError('模型已不可用，请刷新列表。', 409)
    }
  }
  app.get(path + '/price', async c => {
    authorize(c)
    if (!prices) throw new UserError('尚未配置网关定价权限。', 403)
    const model = c.req.query('model') ?? ''
    checkModel(model)
    const priceUsd = await prices.current(model)
    authorize(c)
    c.header('Cache-Control', 'no-store')
    return c.json({ priceUsd })
  })
  app.post(path + '/price', async c => {
    authorize(c)
    if (!prices) throw new UserError('尚未配置网关定价权限。', 403)
    const input = priceChange.safeParse(await c.req.json().catch(() => null))
    if (!input.success) throw new UserError('请核对模型和单次价格。')
    await serialized(async () => {
      authorize(c)
      checkModel(input.data.model)
      await prices.save(input.data, () => authorize(c))
      await refresh()
    })
    return c.json(status(c))
  })
  app.post(path + '/settings', async c => {
    authorize(c)
    const result = settings.safeParse(await c.req.json().catch(() => null))
    if (!result.success) throw new UserError('请核对同步设置。')
    await serialized(async () => {
      authorize(c)
      const { defaultModel, autoSync: enabled = autoSync } = result.data
      const models = discovered ?? accounts.catalog().models.map(({ id, api }) => ({ id, api }))
      if (defaultModel && !models.some(model => model.id === defaultModel)) throw new UserError('模型已不可用，请刷新列表。', 409)
      const runNow = enabled && !autoSync
      commit(models, defaultModel ?? preferred, enabled, lastSyncAt)
      if (runNow) await refresh()
      schedule()
    })
    return c.json(status(c))
  })
  app.post(path + '/channels', async c => {
    authorize(c)
    if (!manager) throw new UserError('尚未配置渠道管理权限。', 403)
    const input = channelEditSchema.safeParse(await c.req.json().catch(() => null))
    if (!input.success) throw new UserError('请核对渠道名称、地址、模型和密钥。')
    await serialized(async () => {
      authorize(c)
      await manager.save(input.data, () => authorize(c))
      await refresh()
    })
    return c.json(status(c))
  })
  return {
    start() {
      started = true
      if (autoSync) void sync().catch(() => {}).finally(schedule)
    },
    async close() {
      shutdown.abort()
      clearTimeout(timer)
      await queue
    },
  }
}
