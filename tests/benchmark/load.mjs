// Runs on a dedicated load-generator CPU inside the isolated Docker network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const [phase, group, template, seconds] = process.argv.slice(2)
const accounts = JSON.parse(readFileSync('/bootstrap.json', 'utf8'))
const origin = 'https://fioly-bench.example.test'
const base = process.env.NODE_EXTRA_CA_CERTS ? origin + '/api/' : 'http://app:4310/api/'
async function call(path, user, body) {
  const headers = { origin, 'content-type': 'application/json' }
  if (user) {
    headers.authorization = 'Bearer ' + user.token
    headers['x-expected-user'] = user.user.id
  }
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) })
  if (response.status !== 200) throw Error('HTTP ' + response.status)
  const bytes = await response.arrayBuffer()
  return { value: JSON.parse(Buffer.from(bytes)), bytes: bytes.byteLength }
}

let info
for (let i = 0; i < 200; i++) {
  try {
    info = (await call('server-info')).value
    break
  } catch { await sleep(150) }
}
assert.ok(info && !info.development)
assert.equal(info.community, template === 'community')
assert.equal(!!info.capabilities.realtimeSse, group !== 'A')
const [alice, bob] = await Promise.all(accounts.slice(0, 2).map(async ({email,password}) =>
  (await call('login', null, { email, password })).value))
const room = (await call('conversations', alice, { kind: 'direct', peerId: bob.user.id })).value
const path = 'conversations/' + room.id + '/messages'
const send = i => call(path, alice, { text: 'Trip planning, lunch and tickets for Kyoto', clientMessageId: 'trip-' + i })
if (phase === 'seed') {
  for (let i = 1; i <= 50; i++) assert.equal((await send(i)).value.seq, i)
  console.log(JSON.stringify({ seeded: 50 }))
  process.exit(0)
}
const jobs = {
  me: [() => call('me', alice), v => v.id === alice.user.id],
  history: [() => call(path + '?limit=50', bob), v => v.length === 50 && v.at(-1).seq === 50],
  sync: [() => call('sync?after=0&compact=1', bob), v => v.cursor > 0 && v.changes.some(c => c.key === room.id)],
  send: [i => send(i), (v,i) => v.seq === i && v.status === 'sent'],
}
const reads = ['me', 'history', 'sync']
function round(n) { return Math.round(n * 1000) / 1000 }
async function request(samples, name, index, scheduled) {
  const [run, valid] = jobs[name]
  const start = performance.now()
  let status = 'ok'
  let bytes = 0
  try {
    const result = await run(index)
    bytes = result.bytes
    if (!valid(result.value, index)) status = 'invalid'
  } catch (error) { status = error.message.slice(0, 32) }
  samples.push([name, round(performance.now() - start), round(start - scheduled), bytes, status])
}
async function stage(label, execute) {
  const start = performance.now()
  const samples = []
  await execute(samples, start)
  console.log(JSON.stringify({ label, ms: round(performance.now() - start), samples }))
}
for (let i = 0; i < 50; i++) {
  const [run, valid] = jobs[reads[i % 3]]
  assert.ok(valid((await run()).value))
}
// Open-loop 10 reads/s. Keep scheduling delays and every failure in the raw output.
await stage('steady', async (samples, start) => {
  const pending = []
  for (let i = 0; i < Number(seconds) * 10; i++) {
    const target = start + i * 100
    await sleep(Math.max(0, target - performance.now()))
    pending.push(request(samples, reads[i % 3], i, target))
  }
  await Promise.all(pending)
  await sleep(Math.max(0, start + Number(seconds) * 1000 - performance.now()))
})
for (const clients of [1, 4, 16, 64]) {
  await stage('c' + clients, async samples => {
    let next = 0
    const total = Math.max(600, clients * 30)
    await Promise.all(Array.from({ length: clients }, async () => {
      while (next < total) {
        const i = next++
        await request(samples, reads[i % 3], i, performance.now())
      }
    }))
  })
}
await stage('write', async samples => {
  for (let i = 51; i <= 300; i++) await request(samples, 'send', i, performance.now())
})
assert.equal((await call(path + '?limit=1', bob)).value[0].seq, 300)
assert.equal((await send(300)).value.seq, 300)
assert.equal((await call(path + '?limit=1', bob)).value[0].seq, 300)
