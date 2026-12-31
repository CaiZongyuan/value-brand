// Exercises the image's real entry point, including Rust writes and the private application worker.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { jsonPost, type Message, type User } from '../../packages/contracts/index.ts'

const binary = resolve(process.env.VALUE_BRAND_SPACE_BINARY || join('target', 'debug',
  process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'))
const spaces = '/api/light-apps/spaces'
const rooms = '/api/conversations'
const directory = mkdtempDisposableSync(join(tmpdir(), 'fioly-instance-'))
const child = spawn(binary, ['--instance'], {
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    DATA_DIR: directory.path, NODE_ENV: 'development', MODULES: 'community', MODEL_GATEWAY: 'mock',
    BETTER_AUTH_SECRET: randomBytes(40).toString('hex'), BETTER_AUTH_URL: 'http://localhost',
    HOST: '127.0.0.1', PORT: '0', FILE_STORAGE: 'local',
  },
})
const closed = once(child, 'close')
const timeout = AbortSignal.timeout(60_000)
const lines = createInterface({ input: child.stdout })
async function check(origin: string) {
  async function request<T>(route: string, authorization = '', body?: object, status = 200): Promise<T> {
    const headers = new Headers({ 'content-type': 'application/json', origin: 'http://localhost' })
    if (authorization) headers.set('authorization', authorization)
    const res = await fetch(origin + route, { ...(body && jsonPost(body)), headers, redirect: 'error', signal: timeout })
    assert.equal(res.status, status, route)
    return res.json() as Promise<T>
  }
  async function login(email: string) {
    const result = await request<{ token: string; user: User }>('/api/login', '', { email, password: '123qwe' })
    return { id: result.user.id, auth: 'Bearer ' + result.token }
  }
  const health = () => request<{ assistant: boolean }>('/api/health')
  assert.equal((await health()).assistant, true)
  const info = await request<{capabilities: Record<string, boolean>}>('/api/server-info')
  assert.ok(info.capabilities.realtimeSse && info.capabilities.inlineApps && info.capabilities.deviceTools)
  const alice = await login('user1@example.test')
  const bob = await login('user2@example.test')
  assert.deepEqual(await request('/api/tools/status', alice.auth), {
    execution: 'device', mcpTools: [], mcpStatus: 'disabled', searchProviders: [],
  })
  const room = await request<{id:string}>(rooms, alice.auth, { kind: 'direct', peerId: bob.id })
  const direct = rooms + '/' + room.id + '/messages'
  const thread = await request<{id:string}>(rooms, alice.auth, { kind: 'topic' })
  const saved = await request<Message>(rooms + '/' + thread.id + '/messages?localApp=1', alice.auth,
    { text: '制作旅行记账本', clientMessageId: randomUUID() })
  assert.equal(saved.localApp, true)
  const response = await fetch(origin + '/api/realtime/events', { headers: { authorization: alice.auth }, signal: timeout })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-accel-buffering'), 'no')
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next() {
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) {
        const chunk = await reader.read()
        if (chunk.done) return null
        buffer += chunk.value
        continue
      }
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (!line.startsWith('data:')) continue
      const data = JSON.parse(line.slice(5))
      assert.deepEqual(Object.keys(data), ['seq'])
      return data.seq as number
    }
  }
  const initial = await next()
  assert.ok(initial !== null)
  await request(rooms, alice.auth, { kind: 'topic', title: '另一话题' })
  const afterWorkerCommit = await next()
  assert.ok(afterWorkerCommit && afterWorkerCommit > initial)
  const space = await request<{id:string;itemGrant:string}>(spaces, alice.auth, { kind: 'list', requestId: randomUUID(),
    title: '京都', state: { items: [{ id: 'rain', checked: false, text: '雨伞' }] } })
  const afterCreate = await next()
  assert.ok(afterCreate && afterCreate > afterWorkerCommit)
  const change = { requestId: randomUUID(), version: 1, itemGrant: space.itemGrant,
    change: { op: 'check', itemId: 'rain', checked: true } }
  const edit = () => request<{version:number}>(spaces + '/' + space.id + '/items', alice.auth, change)
  assert.equal((await edit()).version, 2)
  const afterEdit = await next()
  assert.ok(afterEdit && afterEdit > afterCreate)
  const draft = { text: '准备出发', clientMessageId: randomUUID() }
  const send = () => request<Message>(direct, bob.auth, draft)
  const message = await send()
  assert.ok((await next())! > afterEdit)

  // The space retry holds Rust's connection while waiting for SQLite. Routing the
  // message retry needs that connection too, but health must complete before release.
  const blocker = new DatabaseSync(join(directory.path, 'app.sqlite'))
  try {
    blocker.exec('BEGIN IMMEDIATE')
    const [edited, resent, latency] = await Promise.all([
      edit(),
      wait(350).then(send),
      wait(450).then(async () => {
        const start = performance.now()
        assert.equal((await health()).assistant, true)
        return performance.now() - start
      }),
      wait(1500).then(() => blocker.exec('ROLLBACK')),
    ])
    console.log('Health during SQLite contention (ms)', latency.toFixed(1))
    assert.equal(edited.version, 2)
    assert.equal(resent.id, message.id)
    assert.ok(latency < 500, 'health blocked while a write held the shared connection')
  } finally { blocker.close() }
  assert.equal((await request<Message[]>(direct, alice.auth)).filter(entry => entry.id === message.id).length, 1)
  await request(rooms + '/' + room.id + '/read', alice.auth, { seq: message.seq })
  await request(rooms + '/' + room.id + '/messages?localApp=1', alice.auth,
    { text: '个人应用', clientMessageId: randomUUID() }, 403)
  if (process.platform === 'linux') {
    // Only the private child of this disposable instance may be stopped.
    const children = readFileSync('/proc/' + child.pid + '/task/' + child.pid + '/children', 'utf8').trim().split(' ')
    assert.equal(children.length, 1)
    const pid = Number(children[0])
    const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')
    assert.deepEqual(args.slice(1,5), ['--import', 'tsx', 'apps/server/start.ts', '--private'])
    process.kill(pid, 'SIGKILL')
    for (let i = 0; i < 40 && (await health()).assistant; i++) await wait(10)
    assert.equal((await health()).assistant, false)
    assert.equal((await edit()).version, 2)
    const retry = { text: '恢复后见', clientMessageId: randomUUID() }
    const interim = await request<Message>(direct, alice.auth, retry)
    for (let i = 0; i < 150 && !(await health()).assistant; i++) await wait(150)
    assert.equal((await health()).assistant, true)
    assert.equal((await request<Message>(direct, alice.auth, retry)).id, interim.id)
  }
  await request('/api/logout', alice.auth, {})
  while (await next() !== null) { /* Drain any already committed hints. */ }
  await request('/api/me', alice.auth, undefined, 401)
  assert.equal((await request<User>('/api/me', bob.auth)).id, bob.id)
  const db = new DatabaseSync(join(directory.path, 'app.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM agent_model_calls').get()?.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_runs WHERE sourceId=?').get(saved.id)?.n, 0)
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally { db.close() }
}
try {
  const [ready] = await Promise.race([once(lines, 'line', { signal: timeout }),
    closed.then(() => { throw new Error('Instance failed to start') })])
  const { address } = JSON.parse(ready)
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  await check('http://' + address)
  console.log('Instance authentication, shared SSE, inline app, space replay, direct messages and session revocation passed.')
} finally {
  child.kill()
  await closed
  directory.remove()
}
