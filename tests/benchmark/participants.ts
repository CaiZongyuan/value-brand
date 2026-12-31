// pnpm exec tsx tests/benchmark/participants.ts
import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Participant } from '../../packages/contracts/index.ts'

Object.assign(process.env, { NODE_ENV: 'development', MODEL_GATEWAY: 'mock', MODULES: 'community', FILE_STORAGE: 'local',
  BETTER_AUTH_URL: 'http://localhost', VALUE_BRAND_SPACE_WRITER: 'hono', AUTH_BOOTSTRAP_FILE: '' })
const { createApplication } = await import('../../apps/server/application.ts')
using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-roster-'))
const { app, services, close } = await createApplication(dir.path, false)
try {
  const response = await app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'user1@example.test', password: '123qwe' }) })
  assert.equal(response.status, 200)
  const headers = { authorization: 'Bearer ' + (await response.json()).token }
  const insert = services.db.prepare(
    'INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role) SELECT ?,?,?,0,createdAt,updatedAt,role FROM auth_user WHERE email=?')
  const read = services.users
  let scans = 0
  services.users = () => { scans++; return read() }
  for (const count of [20, 100, 500]) {
    for (let i = read().length; i < count; i++) {
      insert.run('test-' + i, 'Test ' + i, i + '@example.test', 'user1@example.test')
    }
    const samples = []
    for (let n = 0; n < 12; n++) {
      scans = 0
      const start = performance.now()
      const result = await app.request('/api/participants', { headers })
      const roster = await result.json() as Participant[]
      const ms = performance.now() - start
      assert.equal(result.status, 200)
      assert.equal(roster.length, count * 2 + 1)
      assert.equal(roster[count * 2 - 1].ownerId, 'test-' + (count - 1))
      if (n >= 2) samples.push(Number(ms.toFixed(3)))
    }
    console.log(JSON.stringify({ count, scans, samples }))
  }
} finally { await close() }
