import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { localToolNames } from '../contracts/device.ts'
import type { DeviceBroker } from '../contracts/device-server.ts'
import { UserError, type App, type AppEnv, type Services } from '../contracts/server.ts'
import { createDispatch } from './dispatch.ts'
import { createRegistry } from './registry.ts'

export { mountCommunityDeviceRoutes } from './community.ts'

const id = z.string().min(1).max(256).refine(value => !!value.trim() && !value.includes('\0'))
const registration = z.strictObject({
  localOnly: z.boolean().optional(),
  name: z.string().trim().min(1).max(64).refine(name => !name.includes('\0')),
  platform: z.enum(['web', 'android', 'ios', 'desktop']),
  tools: z.array(z.enum(localToolNames)).max(localToolNames.length).transform(tools => [...new Set(tools)]),
})
const empty = z.strictObject({})
const credentials = z.strictObject({ deviceId: id, lease: id })
const release = credentials.extend({ reason: z.enum(['background', 'disabled', 'failed']) })
const operation = credentials.extend({
  step: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('generate'), round: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('tool'), callId: z.string().min(1).max(512).refine(value => !value.includes('\0')),
      local: z.strictObject({ text: z.string().max(100_000), error: z.boolean().optional() }).optional() }),
    z.strictObject({ kind: z.literal('finish') }),
  ]),
})

async function body<T>(c: Context<AppEnv>, schema: z.ZodType<T>) {
  const input = await c.req.json().catch(() => null)
  const result = schema.safeParse(input)
  if (!result.success) throw new UserError('设备请求参数有误')
  return result.data
}

function session(c: Context<AppEnv>) {
  const login = c.get('authSession')
  if (!login || login.expiresAt.getTime() <= Date.now()) throw new UserError('请重新登录', 401)
  return login.id
}

export function createDeviceBroker(app: App, services: Services): DeviceBroker {
  const registry = createRegistry(services.db)
  const tasks = createDispatch(services)
  const limit = bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new UserError('设备请求过大', 413) } })

  function authorize(c: Context<AppEnv>, deviceId: string) {
    registry.checkSession(c.get('user').id, session(c), deviceId)
  }

  app.post('/api/devices/register', limit, async c => {
    const data = await body(c, registration)
    return c.json(registry.register(c.get('user').id, session(c), data))
  })
  app.get('/api/devices', c => {
    return c.json(registry.list(c.get('user').id, session(c)))
  })
  app.post('/api/devices/:deviceId/claim', limit, async c => {
    await body(c, empty)
    const deviceId = c.req.param('deviceId')
    authorize(c, deviceId)
    registry.heartbeat(deviceId)
    return c.json({ job: tasks.claim(deviceId) })
  })
  app.post('/api/devices/:deviceId/offline', limit, async c => {
    await body(c, empty)
    const deviceId = c.req.param('deviceId')
    authorize(c, deviceId)
    registry.heartbeat(deviceId, 'offline')
    tasks.offline(deviceId)
    return c.json({ ok: true })
  })
  app.post('/api/device-runs/:runId/ping', limit, async c => {
    const { deviceId, lease } = await body(c, credentials)
    authorize(c, deviceId)
    tasks.current(deviceId, c.req.param('runId')).renew(lease)
    registry.heartbeat(deviceId)
    return c.json({ ok: true })
  })
  app.post('/api/device-runs/:runId/step', limit, async c => {
    const { deviceId, lease, step } = await body(c, operation)
    const runId = c.req.param('runId')
    authorize(c, deviceId)
    if (step.kind === 'finish' && tasks.acknowledged(deviceId, runId, lease, 'finish')) return c.json({ kind: 'done' })
    const result = tasks.current(deviceId, runId).step(lease, step)
    registry.heartbeat(deviceId)
    return c.json(await result)
  })
  app.post('/api/device-runs/:runId/release', limit, async c => {
    const { deviceId, lease, reason } = await body(c, release)
    const runId = c.req.param('runId')
    authorize(c, deviceId)
    if (!tasks.acknowledged(deviceId, runId, lease, reason)) {
      tasks.current(deviceId, runId).release(lease, reason)
      if (reason !== 'failed') registry.heartbeat(deviceId, reason === 'disabled' ? 'disabled' : 'offline')
    }
    return c.json({ ok: true })
  })

  return { dispatch: tasks.dispatch, capabilities: tasks.capabilities, close: tasks.close }
}
