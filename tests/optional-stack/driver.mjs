// Executed from stdin in a disposable Fioly container on the driver CPU.
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'

const { mode, accounts, origin, credentials, password, ids, seconds, template, started } = config
const endpoint = 'http://rustfs:9000'
const Bucket = 'private-fioly'
const region = 'us-east-1'
const model = 'gpt-4o-mini'

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest()
}

async function s3Request(method, path) {
  const url = new URL(path, endpoint)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex('')
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [method, url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kDate = hmac('AWS4' + credentials.secretAccessKey, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  const res = await fetch(url, {
    method,
    headers: {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`S3 ${method} ${path} HTTP ${res.status}`)
  return res
}

async function retry(fn) {
  const deadline = Date.now() + 30000
  for (;;) {
    try { return await fn() } catch (err) {
      if (Date.now() >= deadline) throw err
      await wait(100)
    }
  }
}

async function request(url, headers = {}, body, expected = 200) {
  const form = body instanceof FormData
  const res = await fetch(url, {
    headers: form ? headers : { ...headers, 'content-type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body && !form ? JSON.stringify(body) : body,
    redirect: 'error', signal: AbortSignal.timeout(10000),
  })
  const path = new URL(url).pathname
  const operation = path.startsWith('/api/user/') ? path : path.split('/')[2]
  assert.equal(res.status, expected, operation + ' HTTP ' + res.status)
  return res
}

async function provision() {
  if (credentials) {
    await retry(() => s3Request('PUT', '/' + Bucket))
    return { FILE_STORAGE: 's3', S3_BUCKET: Bucket, S3_REGION: region, S3_ENDPOINT: endpoint,
      S3_ACCESS_KEY_ID: credentials.accessKeyId, S3_SECRET_ACCESS_KEY: credentials.secretAccessKey }
  }
  async function admin(path, token, body, proof) {
    const headers = {}
    if (token) headers.authorization = 'Bearer ' + token
    if (proof) headers['X-Security-Proof'] = proof
    const result = await (await request('http://new-api:3000/api/' + path, headers, body)).json()
    assert.ok(result.success, path)
    return result.data
  }
  assert.equal((await retry(() => admin('setup'))).status, false)
  const login = { username: 'setup', password }
  await admin('setup', null, { ...login, confirmPassword: password })
  const root = (await admin('user/login', null, login)).access_token
  const context = { scopes: ['user:read', 'user:write'], expires_at: Math.floor(Date.now() / 1000) + 7200 }
  const proof = await admin('verify', root, { method: 'password', scope: 'access_token.generate', password, context })
  const pat = await admin('user/access_tokens', root, { ...context, name: 'probe' }, proof.proof_token)
  assert.ok(pat.token)
  return { MODEL_GATEWAY: 'new-api', MODEL_PROVIDER: 'openai', MODEL_ID: model, NEW_API_ADMIN_TOKEN: pat.token }
}

const api = 'http://app:4310/api/'
async function warm() {
  await retry(async () => assert.ok((await (await request(api + 'health')).json()).assistant))
  const ready = Date.now()
  const info = await (await request(api + 'server-info')).json()
  assert.equal(info.community, template === 'community')
  assert.ok(info.capabilities.realtimeSse && !info.development)
  const sessions = []
  for (const { email, password } of accounts) {
    const { token, user } = await (await request(api + 'login', { origin }, { email, password })).json()
    const headers = { origin, authorization: 'Bearer ' + token, 'x-expected-user': user.id }
    sessions.push({ id: user.id, headers, call: async (path, body) => (await request(api + path, headers, body)).json() })
  }
  const [alice, bob, admin] = sessions
  const room = await alice.call('conversations', { kind: 'direct', peerId: bob.id })
  const path = 'conversations/' + room.id + '/messages'
  for (let i = 1; i <= 50; i++) {
    const message = await alice.call(path, { text: 'Trip planning, lunch and tickets for Kyoto', clientMessageId: 'seed-' + i })
    assert.equal(message.seq, i)
  }
  assert.equal((await bob.call(path + '?limit=50')).length, 50)
  const file = new FormData()
  const content = 'x'.repeat(65536)
  file.set('file', new Blob([content], { type: 'text/plain' }), 'fixture.txt')
  const { id } = await alice.call('files', file)
  assert.ok((await (await request(api + 'files/' + id, alice.headers)).text()) === content)
  await request(api + 'files/' + id, bob.headers, null, 404)
  if (credentials) {
    const Key = 'attachments/' + id
    const head = await s3Request('HEAD', `/${Bucket}/${Key}`)
    assert.equal(Number(head.headers.get('content-length')), content.length)
    await request(endpoint + '/' + Bucket + '/' + Key, {}, null, 403)
  }
  if (mode === 'new-api') {
    const grant = { enabled: true, version: 0, allowedModels: [model], monthlyTokens: null, operationId: 'grant', quotaDelta: 100000 }
    const route = 'admin/model-accounts/' + alice.id
    for (let i = 0; i < 2; i++) assert.equal((await admin.call(route, grant)).remainingQuota, grant.quotaDelta)
    const settings = await alice.call('agent/settings')
    assert.equal(settings.mode, mode)
    assert.equal(settings.remainingQuota, grant.quotaDelta)
  }
  return { ready, verified: Date.now() }
}

// cgroupfs, cgroup v2. Read only the exact container IDs created by the caller.
const mib = 1024 ** 2
function read(id) {
  assert.match(id, /^[a-f0-9]{64}$/)
  const file = name => readFileSync('/sys/fs/cgroup/docker/' + id + '/' + name, 'utf8')
  const stat = (name, key) => Number(file(name).match(new RegExp('^' + key + ' ([0-9]+)', 'm'))[1])
  const bytes = Number(file('memory.current'))
  return { current: bytes / mib, working: (bytes - stat('memory.stat', 'inactive_file')) / mib,
    cpu: stat('cpu.stat', 'usage_usec'), swap: Number(file('memory.swap.current')), oom: stat('memory.events', 'oom'),
    peak: Number(file('memory.peak')) / mib }
}

async function sample() {
  const snapshot = () => Object.values(ids).map(read)
  let coldPeak = 0
  const watch = setInterval(() => {
    coldPeak = Math.max(coldPeak, snapshot().reduce((sum, part) => sum + part.current, 0))
  }, 50)
  let times
  try { times = await warm() } finally { clearInterval(watch) }
  const warmCpuMs = snapshot().reduce((n, row) => n + row.cpu / 1000, 0)
  await wait(Math.max(8000, config.idleAt - Date.now()))
  const series = []
  const start = performance.now()
  do {
    const elapsed = performance.now() - start
    series.push({ elapsed, parts: snapshot() })
    if (elapsed >= seconds * 1000) break
    await wait(1000)
  } while (true)
  const first = series[0], last = series.at(-1)
  const components = Object.keys(ids).map((name, i) => {
    const rows = series.map(row => row.parts[i])
    const mean = key => rows.reduce((sum, row) => sum + row[key], 0) / rows.length
    return { name, current: mean('current'), working: mean('working'), peak: last.parts[i].peak,
      cpu: (last.parts[i].cpu - first.parts[i].cpu) / (last.elapsed * 10),
      swap: Math.max(...rows.map(row => row.swap)), oom: last.parts[i].oom }
  })
  const totals = series.map(row => row.parts.reduce((sum, part) => sum + part.current, 0))
  const sum = key => components.reduce((n, part) => n + part[key], 0)
  return { readyMs: times.ready - started, verifiedMs: times.verified - started, coldPeak, warmCpuMs,
    idleAt: new Date(performance.timeOrigin + start),
    samples: series.length, elapsedMs: last.elapsed, current: sum('current'), working: sum('working'),
    cpu: sum('cpu'), min: Math.min(...totals), max: Math.max(...totals), components }
}

try {
  console.log(JSON.stringify(await (ids ? sample() : provision())))
} catch (err) {
  console.error(err.name, err.message, err.stack?.split('\n').find(line => line.includes('eval')))
  process.exitCode = 1
}
