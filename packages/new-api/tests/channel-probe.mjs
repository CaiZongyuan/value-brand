// From the project root: node --import tsx packages/new-api/tests/channel-probe.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { createAccounts } from '../../model-gateway/accounts.ts'
import { meter } from '../../model-gateway/meter.ts'
import { mountNewApi } from '../panel.ts'
import { createChannelManager } from '../channels.ts'
import { openNewApi } from '../index.ts'

const secret = () => randomBytes(32).toString('hex')
const project = 'vb-channel-test-' + randomBytes(6).toString('hex')
const env = {
  ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', NEW_API_SESSION_SECRET: secret(),
  CENTRIFUGO_TOKEN_SECRET: secret(), CENTRIFUGO_API_KEY: secret(),
}
const override = `
services:
  app:
    env_file: !reset []
  new-api:
    ports: ["127.0.0.1::3000"]
    healthcheck:
      interval: 2s
    environment:
      SSL_CERT_FILE: /certs/cert.pem
    volumes: ["certs:/certs"]
  upstream:
    image: node:24-bookworm-slim
    networks:
      gateway:
        aliases: [openai.example.org, anthropic.example.org]
    volumes: ["certs:/certs:ro"]
    command:
      - node
      - -e
      - |
        const { readFileSync } = require('node:fs')
        const tls = { key: readFileSync('/certs/key.pem'), cert: readFileSync('/certs/cert.pem') }
        require('node:https').createServer(tls, async (req, res) => {
          if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'glm-5.3-flash' }, { id: 'text-embedding-3-large' }] }))
            return
          }
          let body = ''
          for await (const part of req) body += part
          const { model, thinking, reasoning_effort } = JSON.parse(body)
          const anthropic = req.headers.host === 'anthropic.example.org' && req.url === '/v1/messages'
          const openai = req.headers.host === 'openai.example.org' && req.url === '/v1/chat/completions'
          const key = anthropic ? req.headers['x-api-key'] : req.headers.authorization?.slice(7)
          const marker = thinking ? JSON.stringify({ thinking, reasoning_effort }) :
            ['fake-first', 'fake-second', 'fake-third'].includes(key) ? key.slice(5) : 'unexpected'
          res.writeHead(anthropic || openai ? 200 : 400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(anthropic ? {
            id:'msg_1', type:'message', role:'assistant', model, content:[{type:'text',text:marker}],
            stop_reason:'end_turn', usage:{input_tokens:10,output_tokens:5},
          } : {
            id:'chatcmpl-1', object:'chat.completion', created:1, model,
            choices:[{index:0,message:{role:'assistant',content:marker},finish_reason:'stop'}],
            usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15},
          }))
        }).listen(443)
volumes:
  certs:
`
function compose(...args) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'compose.yaml', '-f', '-', '--profile', 'model-gateway', ...args],
    { input: override, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim()
}

// Only the validation lookup is mocked. The gateway uses the private Compose aliases and temporary TLS certificate.
const lookup = dns.lookup
dns.lookup = async host => {
  assert.ok(['openai.example.org', 'anthropic.example.org'].includes(host))
  return [{ family: 4, address: '93.184.216.34' }]
}
syncBuiltinESMExports()
const db = new DatabaseSync(':memory:')
try {
  compose('run', '--rm', '--no-deps', '--entrypoint', 'openssl', 'new-api', 'req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=openai.example.org',
    '-addext', 'subjectAltName=DNS:openai.example.org,DNS:anthropic.example.org', '-keyout', '/certs/key.pem', '-out', '/certs/cert.pem')
  compose('up', '-d', '--wait', '--wait-timeout', '40', 'new-api', 'upstream')
  const address = compose('port', 'new-api', '3000')
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  const origin = 'http://' + address
  async function api(path, auth, body, proof, expected = 200, method = body ? 'POST' : 'GET') {
    const response = await fetch(origin + '/api' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + auth }),
        ...(proof && { 'X-Security-Proof': proof }),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    assert.equal(response.status, expected, path)
    if (expected !== 200) return
    const result = await response.json()
    assert.ok(result.success, path)
    return result.data
  }
  assert.equal((await api('/status')).version, 'v1.0.0-rc.53')
  assert.equal((await api('/setup')).status, false)
  const login = { username: 'setup', password: secret() }
  await api('/setup', null, { ...login, confirmPassword: login.password })
  const root = (await api('/user/login', null, login)).access_token
  async function pat(name, scopes) {
    const context = { scopes, expires_at: Math.floor(Date.now() / 1000) + 7200 }
    const proof = await api('/verify', root, {
      method: 'password', scope: 'access_token.generate', password: login.password, context,
    })
    return (await api('/user/access_tokens', root, { ...context, name }, proof.proof_token)).token
  }
  const basic = ['channel:read', 'channel:write']
  const limited = await pat('limited', basic)
  const token = await pat('manager', [...basic, 'channel:sensitive_write', 'channel:operate'])
  const manager = createChannelManager(db, origin, token)
  assert.equal((await api('/channel/', limited)).total, 0)
  await api('/channel/', limited, { mode: 'single', channel: {} }, null, 403)
  await api('/channel/1/status', limited, { status: 2 }, null, 403)
  await api('/user/1', token, null, null, 403)
  console.log('rc.53: channel:read + channel:write denied creation and status changes (HTTP 403)')

  const model = 'gpt-4o-mini'
  Object.assign(process.env, {
    MODEL_GATEWAY: 'new-api', NEW_API_URL: origin, NEW_API_ENCRYPTION_KEY: secret(),
    NEW_API_ADMIN_TOKEN: await pat('accounts', ['user:read', 'user:write']), NEW_API_MIN_QUOTA: '1',
  })
  delete process.env.NEW_API_PREVIOUS_ENCRYPTION_KEY
  const accounts = openNewApi(db)
  const subject = { kind: 'user', id: 'probe' }
  await accounts.configure(subject, { operationId: 'grant', allowedModels: [model], enabled: true, quotaDelta: 100000 })
  const { apiKey } = await accounts.credentials(subject, model)
  async function relay(anthropic = false) {
    const response = await fetch(origin + (anthropic ? '/v1/messages' : '/v1/chat/completions'), {
      method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32 }),
    })
    const result = await response.json()
    if (!response.ok) return response.status
    return anthropic ? result.content[0].text : result.choices[0].message.content
  }
  const priced = async name => (await api('/pricing', root)).some(item => item.model_name === name)
  const authorize = () => {}
  const create = {
    operationId: 'create', name: 'OpenAI', provider: 'openai', models: [model],
    baseUrl: 'https://openai.example.org', apiKey: 'fake-first', enabled: true,
  }
  assert.equal(await priced(model), false)
  await Promise.all([manager.save(create, authorize), manager.save(create, authorize)])
  const [first, ...others] = await manager.list()
  assert.equal(others.length, 0)
  assert.ok(first.editable && first.enabled)
  assert.ok(!JSON.stringify(first).includes('fake-first'))
  assert.ok(await priced(model))
  assert.equal(await relay(), 'first')

  // Warm pricing with a nonempty result before adding the next model. Drop its POST response after commit.
  const second = { ...create, name: 'Second', operationId: 'lost', models: ['gpt-4o'] }
  const network = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const response = await network(url, options)
    if (url !== origin + '/api/channel/' || options.method !== 'POST') return response
    await response.body.cancel()
    return new Response('')
  }
  try {
    await assert.rejects(manager.save(second, authorize), /待核对/)
  } finally {
    globalThis.fetch = network
  }
  const start = Date.now()
  const listed = await manager.list()
  assert.equal(listed.length, 2)
  assert.ok(listed.some(channel => channel.enabled && channel.models.includes('gpt-4o')))
  console.log('second model listed immediately, warm pricing:', await priced('gpt-4o'))
  process.env.NEW_API_CHANNEL_TOKEN = token
  process.env.NEW_API_PRICING_TOKEN = await pat('prices', ['option:read', 'option:write'])
  const app = new Hono()
  const owner = { id: 'host', role: 'admin', email: 'host@example.test', name: 'Host' }
  const services = { db, community: true, users: () => [owner], notify() {} }
  app.use('*', async (c, next) => { c.set('user', owner); await next() })
  const modelAccounts = createAccounts(services, app, openNewApi)
  const panel = mountNewApi(app, services, modelAccounts)
  const panelPath = '/api/admin/new-api'
  const view = await (await app.request(panelPath)).json()
  assert.deepEqual(view.models, ['gpt-4o', model])
  assert.ok(!JSON.stringify(view).includes('fake-first') && !JSON.stringify(view).includes(token))
  assert.ok(view.canPrice)
  async function post(path, data) {
    const res = await app.request(panelPath + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    })
    assert.equal(res.status, 200, path)
    return res.json()
  }
  const expected = { models: ['glm-5.3-flash', 'gpt-4o-mini'] }
  assert.deepEqual(await post('/upstream-models', { id: first.id, revision: first.revision }), expected)
  assert.deepEqual(await post('/upstream-models', { provider: create.provider, baseUrl: create.baseUrl, apiKey: create.apiKey }), expected)
  const previous = (await (await app.request(panelPath + '/price?model=' + model)).json()).priceUsd
  await post('/price', { model, previous, priceUsd: 0.003 })
  assert.equal(modelAccounts.catalog().models.find(item => item.id === model).cost.requestUsd, 0.003)
  const usage = meter(db, modelAccounts, 'probe', { ...subject, role: 'admin' })
  const attempt = usage.reserve(model, 'first', 1000, 32, 1)
  const before = await accounts.balance(subject)
  const relayResponse = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], thinking: { type: 'enabled' }, reasoning_effort: 'high' }),
  })
  assert.equal(relayResponse.status, 200)
  const reply = await relayResponse.json()
  assert.deepEqual(JSON.parse(reply.choices[0].message.content), { thinking: { type: 'enabled' }, reasoning_effort: 'high' })
  usage.settle(attempt.id, { input: reply.usage.prompt_tokens, output: reply.usage.completion_tokens,
    totalTokens: reply.usage.total_tokens, cacheRead: 0, cacheWrite: 0 })
  assert.equal(usage.totals().costMicros, 3000)
  const unit = await accounts.quotaPerUnit()
  assert.equal(before - await accounts.balance(subject), usage.totals().costMicros * unit / 1_000_000)
  await post('/price', { model, previous: 0.003, priceUsd: previous })
  console.log('Upstream discovery, fixed pricing, model forwarding and the charge in gateway units verified')
  async function changeStatus(enabled) {
    const { editable, ...channel } = (await manager.list()).find(item => item.name === 'Second')
    assert.ok(editable)
    const res = await app.request(panelPath + '/channels', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...channel, enabled, operationId: secret() }),
    })
    assert.equal(res.status, 200)
    const next = await res.json()
    assert.equal(next.error, null)
    assert.deepEqual(next.models, modelAccounts.catalog().models.map(item => item.id))
    return next.models
  }
  assert.deepEqual(await changeStatus(false), [model])
  assert.deepEqual(await changeStatus(true), ['gpt-4o', model])
  await panel.close()
  console.log('Vivian admin panel updated the active catalog before pricing cache expiry')
  await createChannelManager(db, origin, token).save(second, authorize)
  assert.equal((await manager.list()).length, 2)
  while (!await priced('gpt-4o') && Date.now() - start < 65000) await delay(1000)
  console.log('second model pricing after', Date.now() - start, 'ms:', await priced('gpt-4o'))

  await api('/channel/', limited, { id: first.id, priority: 5, tag: 'unchanged' }, null, 200, 'PUT')
  async function edit(operationId, changes) {
    const { editable, ...current } = (await manager.list()).find(channel => channel.id === first.id)
    assert.ok(editable)
    await manager.save({ ...current, operationId, ...changes }, authorize)
    return (await manager.list()).find(channel => channel.id === first.id)
  }
  const renamed = await edit('rename', { name: 'Renamed', models: [model, 'gpt-4o'] })
  assert.equal(renamed.name, 'Renamed')
  assert.deepEqual(renamed.models, [model, 'gpt-4o'])
  assert.equal(await relay(), 'first')
  await edit('rotate', { apiKey: 'fake-second' })
  assert.equal(await relay(), 'second')
  assert.equal((await edit('disable', { enabled: false })).enabled, false)
  assert.equal(typeof await relay(), 'number')
  assert.equal((await edit('enable', { enabled: true })).enabled, true)
  assert.equal(await relay(), 'second')
  const switched = await edit('move', {
    provider: 'anthropic', baseUrl: 'https://anthropic.example.org', apiKey: 'fake-third', models: [model],
  })
  assert.equal(switched.provider, 'anthropic')
  assert.equal(await relay(true), 'third')
  const stored = await api('/channel/' + first.id, token)
  assert.equal(stored.type, 14)
  assert.equal(stored.priority, 5)
  assert.equal(stored.tag, 'unchanged')
  assert.ok(!stored.key)
  await createChannelManager(db, origin, token).save(create, authorize)
  assert.equal((await manager.list()).length, 2)
  console.log('four channel scopes verified, both TLS upstream protocols, config preservation, rotation, enable/disable and replay passed')
} finally {
  db.close()
  dns.lookup = lookup
  syncBuiltinESMExports()
  compose('down', '--volumes', '--timeout', '2')
}
