// Build value-brand-control, then run pnpm exec tsx tests/compat/family.ts.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { jsonPost, type SyncPage } from '../../packages/contracts/index.ts'
import type { App } from '../../packages/contracts/server.ts'
import type { SpaceItem, SpaceItemCommand } from '../../packages/contracts/spaces.ts'
import { login, sessions, type Sessions } from './fixture.ts'

Object.assign(process.env, {
  NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost', TRUSTED_ORIGINS: '',
  BETTER_AUTH_SECRET: randomBytes(40).toString('hex'), MODEL_GATEWAY: 'mock', FILE_STORAGE: 'local',
  MODULES: 'empty', VALUE_BRAND_NEUTTS: '0', VALUE_BRAND_SPACE_WRITER: 'hono',
})
for (const name of ['CENTRIFUGO_TOKEN_SECRET', 'CENTRIFUGO_API_KEY', 'FIOLY_FCM_CREDENTIALS', 'FIOLY_APNS_CREDENTIALS']) {
  delete process.env[name]
}

const { createApplication } = await import('../../apps/server/application.ts')
const path = '/api/light-apps/spaces'
type Account = Sessions['alice']
type Detail = { id: string; version: number; itemGrant: string; state: { items: SpaceItem[] } }

function client(app: App, account: Account) {
  return async function request<T = Detail>(route: string, body?: object, status = 200, method = body ? 'POST' : 'GET') {
    const response = await app.request(route, {
      ...(body && jsonPost(body)), method,
      headers: { authorization: account.authorization, 'X-Expected-User': account.user.id, 'content-type': 'application/json' },
    })
    assert.equal(response.status, status, method + ' ' + route)
    return (response.status === 204 ? null : await response.json()) as T
  }
}

// Go through the actual streaming HTTP adapter. Only the account's sequence may leave the server.
async function stream(origin: string, account: Account, signal: AbortSignal, cookie = false) {
  const headers = new Headers({ 'X-Expected-User': account.user.id })
  if (cookie) headers.set('Cookie', account.cookie)
  else headers.set('Authorization', account.authorization)
  const res = await fetch(origin + '/api/realtime/events', { headers, signal, redirect: 'error' })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type')?.split(';')[0], 'text/event-stream')
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async function next() {
    for (;;) {
      const split = buffer.indexOf('\n')
      if (split < 0) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('Unexpected end of event stream')
        buffer += chunk.value
        continue
      }
      const line = buffer.slice(0, split).trimEnd()
      buffer = buffer.slice(split + 1)
      if (!line.startsWith('data:')) continue
      const data = JSON.parse(line.slice(5))
      assert.deepEqual(Object.keys(data), ['seq'])
      assert(Number.isSafeInteger(data.seq) && data.seq >= 0)
      return data.seq as number
    }
  }
}

async function exercise(dir: string) {
  const initial = await createApplication(dir, false)
  let accounts: Sessions
  let desktop: Account
  let space: Detail
  const state = { items: [{ id: 'rain', text: '雨伞', checked: false }] }
  const create = { requestId: randomUUID(), kind: 'list', title: '全家京都行', state }
  try {
    accounts = await sessions(initial.app)
    desktop = await login(initial.app, accounts.alice.user.email)
    space = await client(initial.app, accounts.alice)(path, create)
  } finally {
    await initial.close()
  }

  const route = path + '/' + space.id
  const itemPath = route + '/items'
  process.env.VALUE_BRAND_SPACE_WRITER = 'rust'
  const runtime = await createApplication(dir)
  const { app, services } = runtime
  const owner = client(app, accounts.alice)
  const editor = client(app, accounts.bob)
  const otherDevice = client(app, desktop)
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
  const add: SpaceItemCommand = { requestId: randomUUID(), version: 2, itemGrant: space.itemGrant,
    change: { op: 'add', item: { id: 'camera', text: '相机', checked: false } } }
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    const origin = 'http://127.0.0.1:' + address.port
    const info = await owner<{ capabilities: { realtimeSse: boolean } }>('/api/server-info')
    assert.equal(info.capabilities.realtimeSse, true)
    assert.deepEqual(await owner(path, create), space)
    const fromDesktop = await stream(origin, desktop, signal, true)
    const fromPhone = await stream(origin, accounts.bob, signal)
    const ownerCursor = await fromDesktop()
    const editorCursor = await fromPhone()
    assert(ownerCursor > 0)
    await owner(route + '/invites', { requestId: randomUUID(), recipientId: accounts.bob.user.id, role: 'editor' })
    assert(await fromPhone() > editorCursor)
    const [invite] = await editor<{ id: string }[]>(path + '/invites')
    await editor(path + '/invites/' + invite.id + '/accept', {})
    const change: SpaceItemCommand = { requestId: randomUUID(), version: 1, itemGrant: invite.id,
      change: { op: 'check', itemId: 'rain', checked: true } }
    const edited = await editor(itemPath, change)
    assert.equal(edited.version, 2)
    assert.deepEqual(await editor(itemPath, change), edited)
    const page = await otherDevice<SyncPage>('/api/sync?compact=1&after=' + ownerCursor)
    assert(page.changes.some(event => event.kind === 'lightSpace' && event.key === space.id))
    while (await fromDesktop() < page.cursor) { /* Coalesced hints may cover several commits. */ }
    assert.equal((await otherDevice(route)).state.items[0].checked, true)
    await owner(itemPath, { ...add, version: 1 }, 409)
    assert.equal((await owner(itemPath, add)).version, 3)
    await owner(route + '/members/' + accounts.bob.user.id, undefined, 204, 'DELETE')
    await editor(itemPath, change, 404)
    await editor(route, undefined, 404)
    const recovered = await editor<SyncPage>('/api/sync?after=' + editorCursor)
    assert.equal(recovered.changes.at(-1)?.key, space.id)
    assert.equal(services.db.prepare('SELECT count(*) AS n FROM agent_model_calls').get()?.n, 0)
    assert.equal((await owner(route)).version, 4)
  } finally {
    stop.abort()
    server.close()
    if ('closeAllConnections' in server) server.closeAllConnections()
    await runtime.close()
  }

  process.env.VALUE_BRAND_SPACE_WRITER = 'hono'
  const restored = await createApplication(dir, false)
  try {
    const owner = client(restored.app, desktop)
    const previous = await owner(itemPath, add)
    assert.equal(previous.version, 4)
    assert.deepEqual(previous.state.items.map(item => item.text), ['雨伞', '相机'])
    await client(restored.app, accounts.bob)(route, undefined, 404)
    const legacy = await owner(route, { requestId: randomUUID(), version: 4, state }, 200, 'PUT')
    assert.equal(legacy.version, 5)
  } finally {
    await restored.close()
  }
  console.log('Family checklist: Hono → Rust → Hono, Cookie + Bearer SSE, replay, revocation and catch-up passed.')
}

const directory = mkdtempDisposableSync(join(tmpdir(), 'fioly-family-'))
try {
  await exercise(directory.path)
} finally {
  directory.remove()
}
