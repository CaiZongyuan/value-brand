// pnpm exec tsx tests/benchmark/participants.ts
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Participant } from '../../packages/contracts/index.ts'
import { spawnServer } from '../../scripts/run-jsonl.mjs'

const exe = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
const binary = [process.env.VALUE_BRAND_CONTROL_BINARY, resolve('target', 'release', exe), resolve('target', 'debug', exe)]
  .find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)))
if (!binary) throw new Error('Build value-brand-control first with cargo build -p value-brand-control.')

using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-roster-'))
const server = await spawnServer({
  command: binary,
  args: ['--instance'],
  env: {
    NODE_ENV: 'development',
    DATA_DIR: dir.path,
    HOST: '127.0.0.1',
    PORT: '0',
    MODEL_GATEWAY: 'mock',
    MODULES: 'community',
    FILE_STORAGE: 'local',
    BETTER_AUTH_URL: 'http://localhost',
    BETTER_AUTH_SECRET: randomBytes(40).toString('hex'),
    AUTH_BOOTSTRAP_FILE: '',
  },
  readyPath: '/api/health',
})
try {
  const response = await fetch(server.baseUrl + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'user1@example.test', password: '123qwe' }),
  })
  assert.equal(response.status, 200)
  const headers = { authorization: 'Bearer ' + (await response.json()).token }
  const db = new DatabaseSync(join(dir.path, 'app.sqlite'))
  try {
    const insert = db.prepare(
      'INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role) SELECT ?,?,?,0,createdAt,updatedAt,role FROM auth_user WHERE email=?',
    )
    const countUsers = () => Number((db.prepare('SELECT count(*) AS n FROM auth_user').get() as { n: number }).n)
    for (const count of [20, 100, 500]) {
      for (let i = countUsers(); i < count; i++) {
        insert.run('test-' + i, 'Test ' + i, i + '@example.test', 'user1@example.test')
      }
      const samples = []
      for (let n = 0; n < 12; n++) {
        const start = performance.now()
        const result = await fetch(server.baseUrl + '/api/participants', { headers })
        const roster = (await result.json()) as Participant[]
        const ms = performance.now() - start
        assert.equal(result.status, 200)
        assert.equal(roster.length, count * 2 + 1)
        if (n >= 2) samples.push(Number(ms.toFixed(3)))
      }
      console.log(JSON.stringify({ count, samples }))
    }
  } finally {
    db.close()
  }
} finally {
  await server.close()
}
