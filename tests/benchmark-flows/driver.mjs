import { randomBytes, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { emit, monitor, ms, now, traffic } from './metrics.mjs'
import { fourSessions, scale, slowReader } from './realtime.mjs'
import { agents, attachments } from './workloads.mjs'

const [, , group, template, hold, origin] = process.argv
const bootstrap = '/data/accounts.json'
if (group === 'seed') {
  const accounts = ['user', 'user', 'admin'].map((role, i) => ({
    role, email: 'person' + i + '@example.test', password: randomBytes(32).toString('hex'), name: 'Test' + i,
  }))
  writeFileSync(bootstrap, JSON.stringify(accounts), { flag: 'wx', mode: 0o600 })
  process.exit(0)
}

// Resolve once. Docker's embedded DNS can otherwise serialize a burst of 1,000 new sockets.
const { address } = await lookup('app', { family: 4 })
const base = 'http://' + address + ':4310/api/'
const errors = {}
function problem(key) {
  errors[key] = (errors[key] || 0) + 1
}
function check(ok, label) {
  if (!ok) throw Error(label)
}
function headers(account) {
  if (!account) return { origin }
  return { origin, authorization: 'Bearer ' + account.token, 'x-expected-user': account.user.id }
}
async function request(path, account, body, options = {}) {
  const method = options.method || (body ? 'POST' : 'GET')
  const h = { ...headers(account), ...options.headers, 'accept-encoding': 'identity' }
  if (body && !Buffer.isBuffer(body)) {
    h['content-type'] = 'application/json'
    body = JSON.stringify(body)
  }
  const operation = method + ' ' + path.split(/[/?]/)[0]
  const start = now()
  let status
  try {
    const res = await fetch(base + path, { method, headers: h, body, redirect: 'error', signal: AbortSignal.timeout(15000) })
    status = res.status
    const bytes = Buffer.from(await res.arrayBuffer())
    const duration = ms(now() - start)
    const key = operation + ' ' + status
    const counts = traffic[key] ??= { count: 0, requestBody: 0, responseBody: 0 }
    counts.count++
    counts.requestBody += body ? Buffer.byteLength(body) : 0
    counts.responseBody += bytes.length
    if (!(options.expected ?? [200]).includes(status)) throw Error('Unexpected status')
    const data = !bytes.length || options.binary ? bytes : JSON.parse(bytes)
    return { data, duration, status, headers: res.headers }
  } catch (error) {
    const reason = operation + ' ' + (error.name === 'TimeoutError' ? 'timeout' : status ?? error.cause?.code ?? error.name)
    problem(reason)
    throw Error(reason)
  }
}
const api = async (...args) => (await request(...args)).data

async function main() {
  for (let i = 0; i < 250; i++) {
    try {
      const res = await fetch(base + 'health', { signal: AbortSignal.timeout(1500) })
      const health = await res.json()
      if (health.ok && health.assistant !== false) break
    } catch { /* Wait for initial migrations. */ }
    await wait(200)
  }
  const info = await api('server-info')
  check(!info.development && info.community === (template === 'community'), 'Unexpected deployment')
  check(!!info.capabilities.realtimeSse === (group === 'D'), 'Unexpected notification mode')
  check(group !== 'D' || info.capabilities.lightSpaces, 'Missing family collaboration support')
  const db = new DatabaseSync('/data/app.sqlite', { readOnly: true })
  db.exec('PRAGMA busy_timeout=2000')
  const accounts = JSON.parse(readFileSync(bootstrap))
  const login = i => api('login', null, { email: accounts[i].email, password: accounts[i].password })
  const loginAt = now()
  const users = await Promise.all([login(0), login(1)])
  const room = await api('conversations', users[0], { kind: 'direct', peerId: users[1].user.id })
  const path = 'conversations/' + room.id + '/messages'
  for (let i = 0; i < 50; i++) {
    const message = await api(path, users[0], { text: 'Kyoto, tickets and lunch', clientMessageId: 'seed-' + i })
    check(message.seq === i + 1, 'Unexpected seed sequence')
  }
  const idle = monitor()
  await wait(500)
  emit('ready', { node: process.version, sse: !!info.capabilities.realtimeSse,
    family: !!info.capabilities.lightSpaces, journal: db.prepare('PRAGMA journal_mode').get().journal_mode }, { resources: idle() })
  const query = db.prepare('SELECT max(seq) AS seq FROM auth_changes WHERE user_id=?')
  const io = {
    users, room, path, db, origin, base, api, request, check, problem, headers,
    cursor: account => query.get(account.user.id).seq,
    send: (user = users[0]) => api(path, user, { text: 'Tickets and lunch', clientMessageId: randomUUID() }),
    sse: !!info.capabilities.realtimeSse, family: !!info.capabilities.lightSpaces,
  }
  if (io.sse) {
    await scale(io, Number(hold))
    await slowReader(io)
  } else {
    // Match the direct room history after 5 x 3 scale writes, 3 offline and 50 paused writes.
    for (let i = 0; i < 68; i++) await io.send()
  }
  // Production permits three logins from one address per ten seconds.
  await wait(Math.max(0, 10500 - (now() - loginAt)))
  await fourSessions(io, [...users, await login(0), await login(1)])
  const chatCounts = db.prepare('SELECT count(*) messages,count(DISTINCT clientId) distinctIds FROM chat_messages WHERE conversationId=?').get(room.id)
  const calls = db.prepare('SELECT count(*) calls FROM agent_model_calls').get().calls
  if (chatCounts.messages !== 131 || chatCounts.distinctIds !== 131 || calls) problem('unexpected direct or family side effects')
  emit('direct-counts', { ...chatCounts, calls })
  await attachments(io)
  await agents(io)
  db.close()
  emit('complete', { errors })
}

main().catch(error => {
  emit('failed', { errors })
  console.error(error)
  process.exit(1)
})
