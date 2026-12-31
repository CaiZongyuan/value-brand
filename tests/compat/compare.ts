// From the repository root: pnpm exec tsx tests/compat/compare.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import type { AppEnv } from '../../packages/contracts/server.ts'
import { seed, sessions, type Sessions } from './fixture.ts'

type Sample = {
  method?: string
  path: string
  bearer?: keyof Sessions
  cookie?: keyof Sessions
  headers?: Record<string, string>
  body?: unknown
  rawBody?: string
  expect: { status: number; body?: unknown }
}
type Capture = { identity?: { instanceId: string; userId: string } }

// Configure the disposable instance before importing any application modules.
Object.assign(process.env, {
  NODE_ENV: 'development', BETTER_AUTH_URL: 'http://localhost',
  BETTER_AUTH_SECRET: randomBytes(40).toString('hex'), TRUSTED_ORIGINS: '',
  MODEL_GATEWAY: 'mock', MODEL_PROVIDER: 'development', FILE_STORAGE: 'local',
  MODULES: 'community', VALUE_BRAND_PRODUCT: 'vivian', VALUE_BRAND_NEUTTS: '0',
})
for (const key of ['FIOLY_FCM_CREDENTIALS', 'FIOLY_APNS_CREDENTIALS', 'CENTRIFUGO_API_KEY', 'MCP_URL']) {
  delete process.env[key]
}

const { createApplication } = await import('../../apps/server/application.ts')
mkdirSync('target', { recursive: true })
const dir = mkdtempDisposableSync(resolve('target', 'read-compat-'))
try {
  const { app, services, close } = await createApplication(dir.path, false)
  const { db } = services
  try {
    const accounts = await sessions(app)
    seed(db, accounts)
    // Both readers use the exact same file. Checkpoint before freezing to exclude WAL sidecars.
    assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode, 'delete')
    db.exec('PRAGMA query_only=ON')
    const snapshot = join(dir.path, 'app.sqlite')
    const before = readFileSync(snapshot)
    const instanceId = String(db.prepare('SELECT id FROM instance').get()!.id)

    // Observe the existing middleware after its single session check, even for access errors.
    // Only Hono sees the credentials. A sample cannot supply the private extension.
    const reference = new Hono<AppEnv & { Bindings: Capture }>()
    reference.use('*', async (c, next) => {
      await next()
      const user = c.get('user')
      if (user) c.env.identity = { instanceId, userId: user.id }
    })
    reference.route('/', app)

    const samples: Sample[] = JSON.parse(readFileSync(join(import.meta.dirname, 'read.json'), 'utf8'),
      (_, value) => {
        if (typeof value !== 'string') return value
        return value.replace(/\{\{(alice|bob|admin)\}\}/g, (_, key: keyof Sessions) => accounts[key].user.id)
      })
    const requests = []
    const responses = []
    for (const sample of samples) {
      const { method = 'GET', path, bearer, cookie } = sample
      const headers = new Headers(sample.headers)
      const body = sample.rawBody ?? JSON.stringify(sample.body)
      if (body !== undefined) headers.set('content-type', 'application/json')
      if (bearer) headers.set('authorization', accounts[bearer].authorization)
      if (cookie) headers.set('cookie', accounts[cookie].cookie)
      const capture: Capture = {}
      const res = await reference.request(path, { method, headers, body }, capture)
      const text = await res.text()
      const output = { status: res.status, body: text ? JSON.parse(text) : null }
      assert.partialDeepStrictEqual(output, sample.expect, 'Hono sample ' + (requests.length + 1) + ' ' + path)
      headers.delete('authorization')
      headers.delete('cookie')
      requests.push(JSON.stringify({ method, path, body, headers: Object.fromEntries(headers), identity: capture.identity }))
      responses.push(output)
    }

    const args = ['run', '--locked', '--quiet', '-p', 'value-brand-control', '--', snapshot]
    if (services.community) args.push('--community')
    const env = { ...process.env }
    delete env.BETTER_AUTH_SECRET
    const results = execFileSync('cargo', args, {
      env, input: requests.join('\n') + '\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
    }).trimEnd().split('\n')
    assert.equal(results.length, requests.length)
    for (const [index, line] of results.entries()) {
      assert.deepStrictEqual(JSON.parse(line), responses[index], 'Axum sample ' + (index + 1) + ' ' + samples[index].path)
    }
    assert.ok(readFileSync(snapshot).equals(before), 'The frozen SQLite file changed during replay')
    console.log('Hono / Axum matched ' + results.length + ' responses. SQLite file unchanged.')
  } finally {
    db.exec('PRAGMA query_only=OFF')
    await close()
  }
} finally {
  dir.remove()
}
