import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type AppEnv, UserError } from '../../contracts/server.ts'
import { type User, jsonPost } from '../../contracts/index.ts'
import type { ChannelManager, NewApiChannel, NewApiStatus } from '../../contracts/new-api.ts'
import { createAccounts } from '../../model-gateway/accounts.ts'
import { mountCatalog } from '../panel.ts'

const path = '/api/admin/new-api'
const admin: User = { id: 'a', role: 'admin', name: 'Admin', email: 'owner@example.test' }
const member: User = { id: 'b', role: 'user', name: 'Member', email: 'member@example.test' }
const channel: NewApiChannel = { id: 1, revision: '1', name: 'AI', provider: 'openai', baseUrl: 'https://models.example.test',
  models: ['x', 'y', 'text-embedding-3-large'], enabled: true, editable: true }
const pricing = (ids: string[]) => Response.json({ success: true, data: ids.map(model_name => ({
  model_name, enable_groups: ['default'], supported_endpoint_types: ['openai'],
})) })
const notify = vi.fn()
let db: DatabaseSync
let current: User[]
let manager: ChannelManager
let panel: ReturnType<typeof mountCatalog>
let channels: NewApiChannel[]
const network = vi.fn(async () => pricing(['x', 'y', 'text-embedding-3-large', 'removed']))

function open() {
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('user', c.req.header('actor') === 'a' ? admin : member)
    return next()
  })
  app.onError((err, c) => {
    if (!(err instanceof UserError)) throw err
    return c.json({ error: err.message }, err.status as 400)
  })
  const services = { db, notify, community: true, users: () => current }
  const accounts = createAccounts(services, app)
  panel = mountCatalog(app, services, accounts, 'https://gateway.example.test', manager)
  async function send(suffix = '', body?: object, user = admin, expected = 200): Promise<NewApiStatus> {
    const response = await app.request(path + suffix, { ...(body && jsonPost(body)), headers: {
      actor: user.id, 'content-type': 'application/json',
    } })
    expect(response.status).toBe(expected)
    const text = await response.text()
    expect(text).not.toMatch(/secret-value|secret-token|gateway[.]example/)
    return JSON.parse(text)
  }
  return { send, accounts }
}

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  current = [admin, member]
  channels = [channel]
  manager = {
    list: vi.fn(async () => channels),
    async save(edit, authorize) {
      authorize()
      channels = [{ ...channel, models: edit.models, name: edit.name }]
    },
  }
  vi.stubEnv('MODEL_GATEWAY', 'new-api')
  vi.stubEnv('MODEL_ID', 'x')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'x', contextWindow: 65536 }]))
  vi.stubEnv('NEW_API_CONSOLE_URL', 'https://newapi.example.test/console/channel')
  vi.stubEnv('NEW_API_AUTO_SYNC', undefined)
  vi.stubGlobal('fetch', network)
})
afterEach(async () => {
  await panel.close()
  db.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

test('admin-only sync, pinned per-user grants and no quota writes on catalog changes', async () => {
  const { send, accounts } = open()
  await send('', undefined, member, 403)
  for (const route of ['/sync', '/settings', '/channels', '/upstream-models', '/price']) await send(route, {}, member, 403)
  expect(network).not.toHaveBeenCalled()
  const state = await send()
  expect(state).toMatchObject({ models: ['x','y'], defaultModel: 'x', consoleUrl: 'https://newapi.example.test/console/channel', autoSync: true })
  expect(accounts.catalog().models[0].contextWindow).toBe(65536)
  db.prepare('INSERT INTO agent_policies VALUES (?,?)').run(member.id,
    JSON.stringify({ allowedModels: ['x'], enabled: true, version: 1, monthlyTokens: 20 }))
  expect(await send('/settings', { defaultModel: 'y' })).toMatchObject({ defaultModel: 'y' })
  const actor = { id: member.id, kind: 'user' as const }
  expect(accounts.selection(actor).models.map(m => m.id)).toEqual(['x'])
  await send('/settings', { defaultModel: 'missing' }, admin, 409)
  channels = [{ ...channel, enabled: false }]
  expect(await send('/sync', {})).toMatchObject({ models: [], defaultModel: null })
  expect(() => accounts.check(actor, 'x')).toThrow()
  expect(db.prepare('SELECT count(*) n FROM agent_policy_changes').get()?.n).toBe(0)
  expect(notify).toHaveBeenCalledWith(member.id, 'agent', 'settings')
})

test('coalesces requests, handles stale pricing, outages and restart while paused', async () => {
  const { send } = open()
  await Promise.all([send('/sync', {}), send('/sync', {})])
  expect(network).toHaveBeenCalledTimes(1)
  await send('/settings', { autoSync: false })
  const saved = await send('/channels', { operationId: crypto.randomUUID(), name: 'other', provider: 'openai',
    baseUrl: 'https://api.openai.com', models: ['fresh'], enabled: true, apiKey: 'secret-value' })
  expect(saved.models).toEqual(['fresh'])
  network.mockRejectedValueOnce(new Error('secret-token'))
  const failed = await send('/sync', {})
  expect(failed.error).toBeTruthy()
  expect(failed.models).toEqual(['fresh'])
  expect(failed.lastSyncAt).toBe(saved.lastSyncAt)
  await panel.close()
  const restarted = open()
  expect(await restarted.send()).toMatchObject({ autoSync: false, models: ['fresh'] })
  channels = []
  expect(await restarted.send('/settings', { autoSync: true })).toMatchObject({ autoSync: true, models: [] })
})

test('background refresh notices console changes and stops after shutdown', async () => {
  vi.useFakeTimers()
  const { accounts } = open()
  panel.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(accounts.catalog().models.map(m => m.id)).toEqual(['x', 'y'])
  channels = [{ ...channel, models: ['foo'], provider: 'anthropic' }]
  await vi.advanceTimersByTimeAsync(60000)
  expect(accounts.catalog().models).toMatchObject([{ id: 'foo', api: 'anthropic-messages' }])
  await panel.close()
  await vi.advanceTimersByTimeAsync(120000)
  expect(network).toHaveBeenCalledTimes(2)
})

test('rechecks the admin role when a response is delayed', async () => {
  const { send } = open()
  network.mockImplementationOnce(async () => { current = [member]; return pricing(['y']) })
  await send('/sync', {}, admin, 403)
})

test('reads upstream models only for an authorized admin and never sends fields from a mixed query', async () => {
  const { send } = open()
  manager.upstreamModels = vi.fn(async () => ['glm-5.3-flash'])
  const body = { baseUrl: 'https://api.example.com', provider: 'openai', apiKey: 'secret-value' }
  await send('/upstream-models', { ...body, id: 42 }, admin, 400)
  await send('/upstream-models', { ...body, baseUrl: 'http://127.0.0.1' }, admin, 400)
  expect(manager.upstreamModels).not.toHaveBeenCalled()
  expect(await send('/upstream-models', body)).toEqual({ models: ['glm-5.3-flash'] })
  manager.upstreamModels = async () => { current = [member]; return ['secret-token'] }
  await send('/upstream-models', { id: 1, revision: 'r1' }, admin, 403)
})

test('updates one fixed price, rejects stale changes, and redacts unrelated gateway options', async () => {
  vi.stubEnv('NEW_API_PRICING_TOKEN', 'secret-token')
  const { send } = open()
  let prices: Record<string, number> = { other: 0.3 }
  const write = vi.fn()
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/pricing')) return pricing(['x'])
    expect(url).toBe('https://gateway.example.test/api/option/')
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer secret-token')
    if (options.method === 'PUT') {
      const { key, value } = JSON.parse(String(options.body))
      expect(key).toBe('ModelPrice')
      prices = JSON.parse(value)
      write(prices)
      return Response.json({ success: true })
    }
    return Response.json({ success: true, data: [{ key: 'ModelPrice', value: JSON.stringify(prices) }, { key: 'secret', value: 'secret-value' }] })
  })
  const change = { previous: null, model: 'x', priceUsd: 0.02 }
  expect(await send('/price?model=x')).toEqual({ priceUsd: null })
  await send('/price', { ...change, priceUsd: -1 }, admin, 400)
  await send('/price', { ...change, model: 'other' }, admin, 409)
  await send('/price', change)
  await send('/price', change)
  expect(write).toHaveBeenCalledExactlyOnceWith({ x: 0.02, other: 0.3 })
  await send('/price', { ...change, priceUsd: 0.04 }, admin, 409)
  await send('/price', { ...change, previous: 0.02, priceUsd: null })
  expect(prices).toEqual({ other: 0.3 })
})
