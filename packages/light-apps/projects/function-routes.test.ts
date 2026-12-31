import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../../auth/testing.ts'
import { jsonPost } from '../../contracts/index.ts'
import type { Services } from '../../contracts/server.ts'
import { mountListShares } from '../shares.ts'
import { mountProjectFunctions } from './function-routes.ts'

const path = '/api/light-apps/functions'
const counter = 'function handle(input, db) { db.count=(db.count||0)+1;return {count:db.count} }'
const call = () => ({ projectId: 'trip', name: 'counter', requestId: randomUUID(), source: counter, input: null })

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function server() {
  const instance = await testServer()
  onTestFinished(instance.close)
  const { app, db } = instance
  mountListShares(app, db)
  mountProjectFunctions(app, { db } as Services)
  async function login(email?: string) {
    const { headers: auth, user } = await instance.login(email)
    const headers = { ...auth, 'X-Expected-User': user.id, 'content-type': 'application/json' }
    return {
      user, headers,
      async run(body: unknown, status = 200, signal?: AbortSignal) {
        const response = await app.request(path + '/run', { ...jsonPost(body), headers, signal })
        expect(response.status).toBe(status)
        if (status === 200) expect(response.headers.get('cache-control')).toBe('no-store')
        return response.json()
      },
      async clear() {
        expect((await app.request(path + '/trip', { method: 'DELETE', headers })).status).toBe(204)
      },
    }
  }
  return { app, db, login, instance: instance.instanceId }
}

test('requires the active login, the expected account and bounded strict JSON', async () => {
  const { app, db, login } = await server()
  const user = await login()
  expect((await app.request(path + '/run', jsonPost(call()))).status).toBe(401)
  for (const id of ['', 'wrong']) {
    const headers = { ...user.headers, 'X-Expected-User': id }
    expect((await app.request(path + '/run', { ...jsonPost(call()), headers })).status).toBe(401)
    expect((await app.request(path + '/trip', { method: 'DELETE', headers })).status).toBe(401)
  }
  const deep = JSON.parse('['.repeat(50) + 'null' + ']'.repeat(50))
  for (const fields of [{ ownerId: 'other' }, { db: {} }, { requestId: 'bad' }, { name: '' }, { projectId: '..' },
    { input: undefined }, { input: { constructor: 1 } }, { input: deep }]) {
    await user.run({ ...call(), ...fields }, 400)
  }
  await user.run({ ...call(), input: '中'.repeat(24000) }, 413)
  await user.run({ ...call(), source: '中'.repeat(45000) }, 413)
  await user.run({ ...call(), source: 'a'.repeat(1024 * 1024) }, 413)
  expect(db.prepare('SELECT * FROM light_project_functions').all()).toEqual([])
})

test('old calls only replay matching receipts and expose no execution path', async () => {
  const { app, db, login, instance } = await server()
  const owner = await login()
  const other = await login('admin@example.test')
  const previous = call()
  const digest = createHash('sha256').update(JSON.stringify([counter, JSON.stringify({ input: null })])).digest('hex')
  const receipts = [{ requestId: previous.requestId, digest, result: { count: 3 } }]
  db.prepare('INSERT INTO light_project_functions VALUES(?,?,?,?,?,?,?)')
    .run(owner.user.id, 'trip', 'counter', 'v3', '{"count":3}', JSON.stringify(receipts), 300)
  const before = db.prepare('SELECT * FROM light_project_functions').get()
  await owner.run(call(), 410)
  await owner.run({ ...call(), source: 'function handle(){while(true){}}' }, 410)
  await owner.run({ ...previous, input: 2 }, 409)
  await owner.run({ ...previous, source: counter + ' ' }, 409)
  await other.run(previous, 410)
  expect(await owner.run(previous)).toEqual({ result: { count: 3 } })
  const url = path + '/trip?instance=' + instance
  const request = (headers: typeof owner.headers, method = 'GET', query = '') => app.request(url + query, { method, headers })
  expect(await (await request(other.headers)).json()).toMatchObject({ functions: [] })
  expect((await app.request(path + '/trip?instance=other', { headers: owner.headers })).status).toBe(409)
  const response = await request(owner.headers)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const copy = await response.json() as { version: string; functions: unknown[] }
  expect(copy.functions).toEqual([{ name: 'counter', state: { count: 3 }, receipts }])
  await other.clear()
  expect((await request(owner.headers, 'DELETE', '&version=stale')).status).toBe(409)
  expect(db.prepare('SELECT * FROM light_project_functions').get()).toEqual(before)
  expect((await request(owner.headers, 'DELETE', '&version=' + copy.version)).status).toBe(204)
  await owner.clear()
  await owner.run(previous, 410)
  expect(db.prepare('SELECT * FROM light_project_functions').all()).toEqual([])
  expect(db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?').get('')?.bytes).toBe(0)
})

test('migration waits for in-flight legacy commits and fences an expired writer', async () => {
  const { app, db, login, instance } = await server()
  const owner = await login()
  const get = () => app.request(path + '/trip?instance=' + instance, { headers: owner.headers })
  db.prepare('INSERT INTO light_project_function_job VALUES(1,?,?,?,?)').run('old', Date.now() + 30_000, owner.user.id, 'trip')
  expect((await get()).status).toBe(409)
  expect((await app.request(path + '/trip', { headers: owner.headers, method: 'DELETE' })).status).toBe(409)
  db.exec('UPDATE light_project_function_job SET expiresAt=0')
  expect((await get()).status).toBe(200)
  expect(db.prepare('SELECT * FROM light_project_function_job').all()).toEqual([])
  db.exec('DELETE FROM auth_session')
  expect((await get()).status).toBe(401)
})
