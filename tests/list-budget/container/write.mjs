import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { disk, inventory, origin, processes, ready, ticksPerSecond } from './metrics.mjs'

const control = process.argv[2] === 'hono'
const id = 'acf04000-eeb1-450a-b221-000000000000'
const route = '/api/light-apps/spaces/' + id
const warmup = 80
const attempts = 1000
const timeoutMs = 10_000
const elapsedUs = start => Math.round((performance.now() - start) * 1000)
let runtime
let transactions = []

if (control) {
  // The compatibility writer exposes synchronous BEGIN/COMMIT on this one connection.
  process.env.VALUE_BRAND_SPACE_WRITER = 'hono'
  const { createApplication } = await import('/app/apps/server/application.ts')
  runtime = await createApplication('/data', false)
  const db = runtime.services.db
  const exec = db.exec.bind(db)
  let begin
  db.exec = sql => {
    if (sql === 'BEGIN IMMEDIATE') begin = { cpu: process.cpuUsage(), time: performance.now() }
    const result = exec(sql)
    if (sql === 'COMMIT' && begin) {
      const us = elapsedUs(begin.time)
      const cpu = process.cpuUsage(begin.cpu)
      transactions.push([us, cpu.user + cpu.system])
      begin = undefined
    }
    if (sql === 'ROLLBACK') begin = undefined
    return result
  }
} else {
  await ready()
}

function request(path, headers = {}, body) {
  const options = { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers },
    body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }
  if (control) return runtime.app.request(path, options)
  return fetch(origin + path, options)
}

async function login(name) {
  const response = await request('/api/login', {}, JSON.stringify({ email: name + '@example.test', password: '123qwe' }))
  assert.equal(response.status, 200, 'login')
  const { user, token } = await response.json()
  const headers = { authorization: 'Bearer ' + token, 'X-Expected-User': user.id }
  const detail = await request(route, headers)
  assert.equal(detail.status, 200, 'list')
  const { itemGrant, version, members, role } = await detail.json()
  assert.equal(version, 1)
  assert.equal(members.length, 3)
  assert.equal(role, name === 'user1' ? 'owner' : 'editor')
  return { headers, itemGrant }
}

function audit() {
  const db = new DatabaseSync('/data/app.sqlite', { readOnly: true, timeout: 5000 })
  try {
    const { version, state } = db.prepare('SELECT version,state FROM light_spaces WHERE id=?').get(id)
    const changes = db.prepare("SELECT max(seq) AS seq, count(*) AS kept FROM auth_changes WHERE kind='lightSpace' AND key=? GROUP BY user_id ORDER BY user_id").all(id)
    const receipts = db.prepare('SELECT min(version) AS first, max(version) AS last, count(distinct version) AS versions FROM light_space_edits WHERE spaceId=?').get(id)
    return { ...inventory(), version, checked: JSON.parse(state).items.filter(item => item.checked).length,
      changesByMember: changes, receipts, otherEdited: db.prepare('SELECT count(*) AS n FROM light_spaces WHERE id<>? AND version<>1').get(id).n }
  } finally {
    db.close()
  }
}

const users = [await login('user1'), await login('user2')]
const initial = audit()
const coldFiles = disk()
const errors = []
const samples = []
const diskChanges = []
let previousEnd
let lastRequest

function sampleDisk(index) {
  const files = disk()
  if (!isDeepStrictEqual(files, diskChanges.at(-1)?.files)) diskChanges.push({ index, files })
}

async function check(version) {
  const { headers, itemGrant } = users[(version - 1) % 2]
  const requestId = 'abb00000-eeb1-450a-b221-' + String(version).padStart(12, '0')
  const itemIndex = (version - 1) % 20
  const checked = Math.floor((version - 1) / 20) % 2 === 0
  const body = JSON.stringify({ requestId, version, itemGrant, change: { op: 'check', itemId: 'i' + itemIndex, checked } })
  lastRequest = { headers, body }
  transactions = []
  let status = 0
  let failure
  let bytes = 0
  const queued = previousEnd ? elapsedUs(previousEnd) : 0
  const start = performance.now()
  try {
    const response = await request(route + '/items', headers, body)
    status = response.status
    const raw = await response.text()
    previousEnd = performance.now()
    bytes = Buffer.byteLength(raw)
    if (status !== 200) failure = 'http'
    else {
      const detail = JSON.parse(raw)
      const items = detail.state.items
      if (detail.id !== id || detail.itemGrant !== itemGrant || detail.version !== version + 1 || items.length !== 20
        || !items.every((item, i) => item.id === 'i' + i && item.text === '物品' + i && item.checked === (i <= itemIndex ? checked : !checked))) {
        failure = 'projection'
      }
      if (control && transactions.length !== 1) failure = 'transaction count'
    }
  } catch (error) {
    previousEnd = performance.now()
    failure = error.name === 'TimeoutError' ? 'timeout' : 'transport or parse'
  }
  if (failure) errors.push({ version, status, failure })
  if (version > warmup) {
    const us = Math.round((previousEnd - start) * 1000)
    samples.push([status, us, queued, Buffer.byteLength(body), bytes, ...(transactions[0] ?? [])])
    sampleDisk(version - warmup)
  }
}

for (let version = 1; version <= warmup; version++) await check(version)
const before = audit()
sampleDisk(0)
const startCpu = control ? process.cpuUsage() : processes()
const start = performance.now()
previousEnd = undefined
for (let n = 1; n <= attempts; n++) await check(warmup + n)
const elapsed = elapsedUs(start)
const endCpu = control ? process.cpuUsage() : processes()
const after = audit()
// Same request ID, account and payload after an assumed lost response, outside the timed loop.
const replay = await request(route + '/items', lastRequest.headers, lastRequest.body)
const replayVersion = replay.ok ? (await replay.json()).version : null
await sleep(1000)
const final = audit()
sampleDisk(attempts + 1)
const columns = ['status', 'requestUs', 'gapUs', 'requestBodyBytes', 'responseBodyBytes']
if (control) columns.push('transactionUs', 'transactionCpuUs')
const result = { warmup, attempts, timeoutMs, elapsed, initial, coldFiles, before, after, replayStatus: replay.status,
  replayVersion, final, startCpu, endCpu, ticksPerSecond, errors, diskChanges, columns, samples }
await runtime?.close()
console.log(JSON.stringify(result))
