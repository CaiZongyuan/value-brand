import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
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
  return { app, db, login }
}

// Pause exactly between real execution and the commit, without timing assumptions.
function beforeCommit(action: () => unknown) {
  const terminate = Worker.prototype.terminate
  vi.spyOn(Worker.prototype, 'terminate').mockImplementationOnce(async function(this: Worker) {
    const code = await terminate.call(this)
    await action()
    return code
  })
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

test('partitions by account, project and function and clears only the caller’s selected project', async () => {
  const { login, db } = await server()
  const owner = await login()
  const admin = await login('admin@example.test')
  const first = call()
  for (const result of await Promise.all([owner.run(first), owner.run(first)])) expect(result).toEqual({ result: { count: 1 } })
  await owner.run({ ...first, source: counter + ' ' }, 409)
  await owner.run({ ...first, input: 1 }, 409)
  expect(await owner.run(call())).toEqual({ result: { count: 2 } })
  expect(await owner.run(first)).toEqual({ result: { count: 1 } })
  expect(await admin.run(first)).toEqual({ result: { count: 1 } })
  expect(await owner.run({ ...first, name: 'other' })).toEqual({ result: { count: 1 } })
  expect(await owner.run({ ...first, projectId: 'other' })).toEqual({ result: { count: 1 } })
  await owner.clear()
  await owner.clear()
  expect(db.prepare('SELECT count(*) AS n FROM light_project_functions').get()?.n).toBe(2)
  expect(await owner.run(call())).toEqual({ result: { count: 1 } })
  expect(await owner.run({ ...call(), name: 'other' })).toEqual({ result: { count: 1 } })
  expect(await owner.run({ ...call(), projectId: 'other' })).toEqual({ result: { count: 2 } })
  expect(await admin.run(call())).toEqual({ result: { count: 2 } })
})

test('keeps only bounded receipts, charges shared quotas atomically and stores no program or input', async () => {
  const { login, db } = await server()
  const owner = await login()
  for (let i = 1; i <= 9; i++) {
    expect(await owner.run({ ...call(), input: 'private input' })).toEqual({ result: { count: i } })
  }
  const row = db.prepare('SELECT * FROM light_project_functions').get()!
  expect(JSON.stringify(row)).not.toMatch(/private input|function handle/)
  expect(JSON.parse(String(row.receipts))).toHaveLength(8)
  const usage = db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?')
  const set = db.prepare('UPDATE light_app_share_usage SET bytes=? WHERE ownerId=?')
  for (const [key, cap] of [[owner.user.id, 2], ['', 128]] as const) {
    expect(usage.get(key)?.bytes).toBe(row.bytes)
    set.run(cap * 1024 * 1024, key)
    await owner.run({ ...call(), source: 'function handle(i, db){db.x="x".repeat(1000);return null}' }, 413)
    expect(db.prepare('SELECT * FROM light_project_functions').get()).toEqual(row)
    set.run(row.bytes, key)
  }
  await owner.clear()
  expect(usage.get(owner.user.id)).toBeUndefined()
  expect(usage.get('')?.bytes).toBe(0)
})

test('rechecks session, execution slot and revision after the worker exits, even on the first write', async () => {
  const { db, login } = await server()
  const owner = await login()
  beforeCommit(async () => {
    await owner.run(call(), 429)
    await owner.clear()
  })
  await owner.run(call(), 409)
  expect(await owner.run(call())).toEqual({ result: { count: 1 } })
  beforeCommit(() => db.exec("UPDATE light_project_functions SET revision='concurrent'"))
  await owner.run(call(), 409)
  const controller = new AbortController()
  beforeCommit(() => controller.abort())
  await owner.run(call(), 408, controller.signal)
  beforeCommit(() => db.exec('DELETE FROM auth_session'))
  await owner.run(call(), 401)
  expect(db.prepare('SELECT state FROM light_project_functions').get()?.state).toBe('{"count":1}')
  expect(db.prepare('SELECT * FROM light_project_function_job').all()).toEqual([])
})

test('worker failures never commit temporary changes, reveal guest exceptions or consume a request id', async () => {
  const { login, db } = await server()
  const owner = await login()
  const request = call()
  for (const body of ['throw new Error("private input")', 'return fetch("https://example.test")', 'return "中".repeat(30000)']) {
    const error = await owner.run({ ...request, source: 'function handle(i,db){db.count=99;' + body + '}' }, 422)
    expect(JSON.stringify(error)).not.toContain('private input')
  }
  await owner.run({ ...request, source: 'function handle(i,db){db.count=99;while(true){}}' }, 408)
  expect(db.prepare('SELECT * FROM light_project_function_job').all()).toEqual([])
  expect(await owner.run(request)).toEqual({ result: { count: 1 } })
})
