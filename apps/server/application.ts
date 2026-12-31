import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import { serveStatic } from '@hono/node-server/serve-static'
import { UserError, type AppEnv, type Services, type Base } from '../../packages/contracts/server.ts'
import { createAuth, createNotify, mountRealtime } from '../../packages/auth/index.ts'
import { mountMobilePush } from '../../packages/auth/mobile-push.ts'
import { mobilePushChannels } from './mobile-push.ts'
import { spaceWriter } from './space-writer.ts'
import { createChat } from '../../packages/messaging/index.ts'
import { createPersonal } from '../../packages/personal/index.ts'
import { createFiles } from '../../packages/files/index.ts'
import { createAgent } from '../../packages/agent/index.ts'
import { createRunContent } from '../../packages/agent/run-content.ts'
import { openNewApi } from '../../packages/new-api/index.ts'
import { mountNewApi } from '../../packages/new-api/panel.ts'
import { mountMembership } from '../../packages/membership/routes.ts'
import { mountListShares } from '../../packages/light-apps/shares.ts'
import { mountProjectFunctions } from '../../packages/light-apps/projects/function-routes.ts'
import { mountSpaces } from '../../packages/light-apps/spaces.ts'
import { mountWidgetPlugins } from '../../packages/light-apps/widgets/plugin-routes.ts'
import { mountWatches } from '../../packages/light-apps/watches/index.ts'
import { createDeviceBroker, mountCommunityDeviceRoutes } from '../../packages/devices/index.ts'
import { mountConversationInsights } from './insight-routes.ts'
import { loadVoices, mountSpeech } from './speech.ts'
import { product, webIdentity } from '../../products/config.ts'

export async function createApplication(dir: string, startWorkers = true, behindAxum = false) {
  const channels = await mobilePushChannels()
  const mobilePush = Object.keys(channels)
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'app.sqlite'))
  db.exec(
    'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS instance(id TEXT PRIMARY KEY)',
  )
  db.prepare('INSERT INTO instance SELECT ? WHERE NOT EXISTS (SELECT 1 FROM instance)').run(randomUUID())
  const id = db.prepare('SELECT id FROM instance').get()!.id
  const app = new Hono<AppEnv>()
  let voices: ReturnType<typeof loadVoices> | undefined
  if (process.env.VALUE_BRAND_NEUTTS === '1') {
    try {
      voices = loadVoices(process.env.VALUE_BRAND_VOICE_DIR || join(dir, 'voices'))
    } catch {
      console.warn('NeuTTS unavailable. Check the two voice references and transcript in the private voice directory.')
    }
  }
  const community = process.env.MODULES ? process.env.MODULES !== 'empty' : product.modules.includes('community')
  const allowed = new Set([
    'app://localhost',
    'https://localhost',
    ...[process.env.BETTER_AUTH_URL, ...(process.env.TRUSTED_ORIGINS || '').split(',')]
      .filter((item): item is string => !!item?.trim())
      .map((value) => new URL(value.trim()).origin),
  ])
  if (process.env.NODE_ENV === 'development') {
    for (const host of ['127.0.0.1', 'localhost']) {
      for (const port of [4310, 5173]) allowed.add(`http://${host}:${port}`)
    }
    allowed.add('http://localhost')
  }
  app.use('*', secureHeaders({ crossOriginResourcePolicy: false }))
  app.use(
    '/api/*',
    cors({
      origin: (origin) => (allowed.has(origin) ? origin : null),
      credentials: true,
      allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Expected-User', 'Range', 'If-Range'],
      exposeHeaders: ['ETag', 'Accept-Ranges', 'Content-Range', 'Content-Disposition', 'Retry-After'],
    }),
  )
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const origin = c.req.header('origin')
    if (origin && !allowed.has(origin) && !['GET', 'HEAD'].includes(c.req.method))
      throw new UserError('请使用本实例的客户端访问', 403)
    await next()
  })
  app.onError((err, c) => {
    if (err instanceof UserError) return Response.json({ error: err.message }, { status: err.status })
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
    if (err instanceof SyntaxError && c.req.header('content-type')?.includes('json'))
      return c.json({ error: '请求数据格式有误' }, 400)
    console.error('Request failed', c.req.method, c.req.path.split('/').slice(0, 3).join('/'), err.name)
    return c.json({ error: '服务暂时无法完成请求，请稍后重试' }, 500)
  })
  app.get('/api/health', (c) => c.json({ ok: true }))
  app.get('/api/ready', c => {
    try {
      const row = db.prepare('SELECT id FROM instance WHERE id = ? AND NOT (SELECT query_only FROM pragma_query_only)').get(id)
      if (row) return c.json({ ok: true })
    } catch {
      // Keep database errors and filesystem details off the public probe.
    }
    return c.json({ ok: false }, 503)
  })
  app.get('/api/server-info', (c) =>
    c.json({
      id,
      name: process.env.APP_NAME || product.name,
      version: 1,
      serverVersion: webIdentity.version,
      protocolVersion: 1,
      capabilities: {
        polls: community, memberInvitations: true, membership: true, media: true, localOnly: true, listShares: true,
        messageReceipt: true, realtimeSse: true, inlineApps: true,
        deviceTools: true, communityAppointments: community,
        ...(mobilePush.length && { mobilePush }),
        lightSpaces: true, widgetModel: true, lightWatches: true, appProjects: true, projectSync: true, widgetSync: true,
        ...(voices && { neuTts: true }),
      },
      community,
      development: process.env.NODE_ENV === 'development',
      realtime: process.env.REALTIME_URL || null,
      model: process.env.MODEL_ID || null,
    }),
  )
  const base: Base = { db, dir, community, notify: createNotify(db), users: () => auth.users() }
  const auth = await createAuth(app, base)
  if (community) mountCommunityDeviceRoutes(app, db)
  app.use('/api/*', auth.authenticate)
  app.use('/api/*', async (c, next) => {
    const expected = c.req.header('X-Expected-User')
    if (expected && expected !== c.get('user').id) throw new UserError('当前账号已变更，请重新登录', 401)
    await next()
  })
  mountRealtime(app, base)
  mountListShares(app, db)
  const writer = behindAxum ? undefined : spaceWriter(dir, String(id))
  // The private worker initializes the existing tables. Only the public Rust process writes spaces.
  mountSpaces(app, base, behindAxum ? async () => { throw new UserError('请通过实例入口提交', 503) } : writer?.write)
  if (voices) mountSpeech(app, voices, db)
  const services = { ...base } as Services
  const personal = createPersonal(app, services)
  services.personal = personal
  services.files = createFiles(app, services)
  if (community) {
    const { createCommunity } = await import('../../modules/community/index.ts')
    services.communityModule = createCommunity(app, services)
  }
  services.devices = createDeviceBroker(app, services)
  const chat = createChat(app, services)
  const push = mountMobilePush(app, db, channels)
  services.chat = chat
  const content = createRunContent(services)
  mountConversationInsights(app, db, chat.visibleFrom, content.attachThinking)
  const agent = createAgent(services, app, openNewApi, content)
  const gateway = mountNewApi(app, services, agent.accounts)
  mountMembership(app, services, agent.accounts)
  services.respond = agent.respond
  mountWidgetPlugins(app, services)
  mountProjectFunctions(app, services)
  const watches = mountWatches(app, services)
  const valid = services.chat.valid.bind(services.chat)
  services.chat.valid = (run) => (run.id.startsWith('plan:') ? personal.valid(run) : valid(run))
  app.all('/api/*', (c) => c.json({ error: '请求的接口不存在' }, 404))
  if (existsSync(resolve('apps/web/dist/index.html'))) {
    app.use('*', serveStatic({
      root: './apps/web/dist', precompressed: true,
      onFound(_path, c) {
        const hashed = /^[/]assets[/].+-[a-zA-Z0-9_-]{8,}[.][a-zA-Z0-9]+$/.test(c.req.path)
        c.header('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache')
        c.header('Vary', 'Accept-Encoding')
      },
    }))
    app.get('*', serveStatic({ path: './apps/web/dist/index.html', onFound(_path, c) { c.header('Cache-Control', 'no-cache') } }))
  }
  try {
    await writer?.start()
  } catch (error) {
    await close()
    throw error
  }
  if (startWorkers) {
    auth.start()
    push?.start()
    gateway?.start()
    services.chat.pump()
    services.personal.start()
    watches.start()
  }
  async function close() {
    push?.close()
    await writer?.close()
    await watches.close()
    await gateway?.close()
    services.personal.close()
    services.chat.close()
    services.devices?.close()
    await agent.close()
    services.files.close()
    services.communityModule?.close()
    auth.close()
    db.close()
  }
  return { app, services, close }
}
