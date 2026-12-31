// Run from the project root with node --import tsx packages/new-api/tests/probe.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { openNewApi } from '../index.ts'
import { createAgent } from '../../agent/index.ts'
import { createFiles } from '../../files/index.ts'
import { enroll, membershipPolicy } from '../../membership/store.ts'
import { createAccounts } from '../../model-gateway/accounts.ts'
import { discoverModels } from '../../model-gateway/discovery.ts'
import { fixture } from '../../messaging/tests/fixture.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const pdf = Buffer.from([
  '%PDF-1.4', '1 0 obj', '<< /Type /Catalog /Pages 2 0 R >>', 'endobj',
  '2 0 obj', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'endobj',
  '3 0 obj', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> /Contents 4 0 R >>', 'endobj',
  '4 0 obj', '<< /Length 15 >>', 'stream', '0 0 10 10 re f', 'endstream', 'endobj',
  'xref', '0 5', '0000000000 65535 f ', '0000000009 00000 n ', '0000000058 00000 n ', '0000000115 00000 n ',
  '0000000219 00000 n ', 'trailer', '<< /Size 5 /Root 1 0 R >>', 'startxref', '283', '%%EOF', '',
].join('\n'))
const secret = () => randomBytes(32).toString('hex')
const project = 'vb-new-api-test-' + randomBytes(6).toString('hex')
const env = {
  ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', NEW_API_SESSION_SECRET: secret(),
  CENTRIFUGO_TOKEN_SECRET: secret(), CENTRIFUGO_API_KEY: secret(),
}
let override = `
services:
  app:
    env_file: !reset []
  new-api:
    ports: ["127.0.0.1::3000"]
    healthcheck:
      interval: 2s
  upstream:
    image: node:24-bookworm-slim
    command: ["node", "/provider.mjs"]
    networks: [gateway]
    environment:
      PROBE_PNG: "${png.toString('base64')}"
      PROBE_PDF: "${pdf.toString('base64')}"
    volumes:
      - ./packages/new-api/tests/provider.mjs:/provider.mjs:ro
  snapshot:
    image: node:24-bookworm-slim
    network_mode: none
    command: ["node", "-e", "require('node:fs').cpSync('/source','/copy',{ recursive:true })"]
    volumes: ["new-api-data:/source:ro", "restored:/copy"]
volumes:
  restored:
`
function compose(...args) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'compose.yaml', '-f', '-', '--profile', 'model-gateway', ...args],
    { input: override, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim()
}

const db = new DatabaseSync(':memory:')
try {
  compose('up', '-d', '--wait', '--wait-timeout', '40', 'new-api', 'upstream')
  const address = compose('port', 'new-api', '3000')
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  const origin = 'http://' + address
  async function admin(path, auth, body, proof) {
    const response = await fetch(origin + '/api' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + auth }),
        ...(proof && { 'X-Security-Proof': proof }),
      },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.ok(response.ok && result.success, path + ' failed, status ' + response.status)
    return result.data
  }
  const status = await admin('/status')
  console.log('version', status.version, 'quota_per_unit', status.quota_per_unit)
  assert.equal((await admin('/setup')).status, false)
  const login = { username: 'setup', password: secret() }
  await admin('/setup', null, { ...login, confirmPassword: login.password })
  const root = (await admin('/user/login', null, login)).access_token
  const context = { scopes: ['user:read', 'user:write'], expires_at: Math.floor(Date.now() / 1000) + 7200 }
  const proof = await admin('/verify', root, {
    method: 'password', scope: 'access_token.generate', password: login.password, context,
  })
  const pat = await admin('/user/access_tokens', root, { ...context, name: 'probe' }, proof.proof_token)
  const model = 'gpt-4o-mini'
  await admin('/channel/', root, { mode: 'single', channel: {
    type: 1, name: 'test', key: secret(), models: model, group: 'default', base_url: 'http://upstream:3001',
  } })
  Object.assign(process.env, {
    MODEL_GATEWAY: 'new-api', NEW_API_URL: origin + '/v1/', NEW_API_ADMIN_TOKEN: pat.token, NEW_API_ENCRYPTION_KEY: secret(),
    MODEL_ID: model, MODEL_CATALOG: JSON.stringify([{ id: model, minQuota: 5 }]), NEW_API_MIN_QUOTA: '1',
    MODEL_BASE_URL: 'https://direct.invalid', MODEL_API_KEY: 'unused', FILE_STORAGE: 'local',
  })
  delete process.env.NEW_API_PREVIOUS_ENCRYPTION_KEY
  const gateway = openNewApi(db)
  const subject = { kind: 'user', id: 'alice' }
  const policy = { enabled: true, allowedModels: [model], operationId: 'grant', quotaDelta: 100000 }
  await Promise.all([gateway.configure(subject, policy), gateway.configure(subject, policy)])
  await openNewApi(db).configure(subject, policy)
  assert.equal(await gateway.balance(subject), 100000)
  const receipt = db.prepare('SELECT request_id FROM new_api_operations').get()
  assert.ok(receipt.request_id)
  const grants = await admin('/log/?type=1&request_id=' + encodeURIComponent(receipt.request_id), root)
  assert.equal(grants.total, 1)
  const { apiKey, baseUrl } = await gateway.credentials(subject, model)
  assert.equal(baseUrl, origin + '/v1')
  console.log('provision, replay, balance and receipt verified')

  async function relay(prompt, key = apiKey, name = model) {
    return fetch(baseUrl + '/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: name, messages: [{ role: 'user', content: prompt }], max_tokens: 32,
        stream: true, stream_options: { include_usage: true },
      }),
    })
  }
  const stream = await relay('hello')
  const output = await stream.text()
  assert.equal(stream.status, 200)
  assert.ok(output.includes('[DONE]') && output.includes('"total_tokens":30'))
  const requestId = stream.headers.get('X-Oneapi-Request-Id')
  assert.ok(requestId)
  const logs = await admin('/log/?type=2&request_id=' + encodeURIComponent(requestId), root)
  assert.equal(logs.total, 1)
  const log = logs.items[0]
  const remaining = await gateway.balance(subject)
  assert.ok(log.quota > 0 && 100000 - remaining === log.quota)
  assert.equal(log.prompt_tokens, 20)
  assert.equal(log.completion_tokens, 10)
  assert.ok(!JSON.stringify(log).includes('hello'))
  console.log('SSE, token count, request ID and log verified, charged quota', log.quota)
  const messages = await fetch(origin + '/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, stream: true }),
  })
  assert.ok(messages.ok && (await messages.text()).includes('message_stop'))
  console.log('Anthropic-compatible stream, balance', await gateway.balance(subject))

  // Exercise the public management route, messaging queue, Pi auth and both SDKs against the same gateway.
  async function agentCall(provider, scenario = 'funded') {
    process.env.MODEL_PROVIDER = provider
    const low = scenario !== 'funded'
    process.env.MODEL_CATALOG = JSON.stringify([scenario === 'default' ? { id: model } : { id: model, minQuota: 5 }])
    // Leave enough for the gateway's own precharge, then cross the application's floor in one turn.
    const floor = scenario === 'media' ? 5000 : 1
    process.env.NEW_API_MIN_QUOTA = String(floor)
    const f = fixture(db)
    const directory = mkdtempDisposableSync(join(import.meta.dirname, '.probe-'))
    f.services.dir = directory.path
    f.services.files = createFiles(f.app, f.services)
    const agent = createAgent(f.services, f.app, openNewApi)
    f.services.respond = agent.respond
    try {
      const actor = low ? f.bob : f.alice
      const grant = low ? { ...policy, operationId: 'guard', quotaDelta: 1 } : policy
      const update = { ...grant, monthlyTokens: 100000, version: 0 }
      const path = 'admin/model-accounts/' + actor.id
      await f.request(actor, path, update, 403)
      const account = await f.request(f.admin, path, update)
      assert.equal(account.id, actor.id)
      assert.deepEqual(await f.request(f.admin, path, update), account)
      const before = await f.request(actor, 'agent/settings')
      const room = f.chat.main(actor)
      async function send(clientMessageId, attachments = []) {
        const started = performance.now()
        f.chat.send(actor, room, { text: 'hello', clientMessageId, attachments })
        let reply
        do {
          await delay(15)
          reply = (await f.messages(room, actor)).at(-1)
        } while (reply.status === 'streaming' && performance.now() - started < 15000)
        return reply
      }
      async function checkMedia(extension, bytes) {
        const form = new FormData()
        form.set('file', new Blob([bytes]), 'probe.' + extension)
        const upload = await f.app.request('/api/files', { method: 'POST', body: form, headers: { 'x-user': actor.id } })
        assert.equal(upload.status, 200)
        const file = await upload.json()
        const prior = await f.request(actor, 'agent/settings')
        const answer = await send(provider + '-' + extension, [file])
        const detail = await f.request(actor, 'agent/runs/' + answer.runId + '?content=1')
        const current = await f.request(actor, 'agent/settings')
        const calls = db.prepare(`SELECT subject,state,reserved,totalTokens FROM agent_model_calls
          WHERE runId=? AND turn LIKE 'attachment:%'`).all(answer.runId)
        assert.equal(calls.length, 1, JSON.stringify({ provider, extension, low, status: answer.status, error: detail.errorCode,
          before: prior.remainingQuota, after: current.remainingQuota, tokens: detail.totalTokens }))
        assert.equal(calls[0].subject, actor.id)
        assert.equal(calls[0].reserved, 0)
        assert.equal(current.usedTokens - prior.usedTokens, detail.totalTokens)
        const visible = JSON.stringify(detail)
        assert.ok(!visible.includes(bytes.toString('base64')) && !visible.includes(apiKey) && !visible.includes(origin))
        if (low) {
          assert.equal(answer.status, 'failed')
          assert.equal(detail.errorCode, 'quota_exhausted')
          assert.equal(calls[0].state, 'rejected')
          assert.equal(calls[0].totalTokens, null)
          assert.equal(detail.totalTokens, 30)
          assert.equal(current.remainingQuota, floor - log.quota)
          console.log('Pi media refused after first turn, Quota still', current.remainingQuota)
          return
        }
        assert.equal(answer.status, 'sent', answer.text)
        assert.equal(answer.text, 'verified-' + extension)
        assert.equal(calls[0].state, 'settled')
        assert.equal(calls[0].totalTokens, 30)
        assert.equal(detail.totalTokens, 90)
        assert.equal(prior.remainingQuota - current.remainingQuota, log.quota * 3)
        console.log('Pi', provider, extension, 'raw tokens', detail.totalTokens, 'Quota', prior.remainingQuota - current.remainingQuota)
      }
      const network = globalThis.fetch
      const attempts = []
      if (low) globalThis.fetch = async (url, options) => {
        const response = await network(url, options)
        if (String(url).endsWith('/chat/completions')) {
          const error = response.ok ? undefined : (await response.clone().json()).error
          attempts.push({ status: response.status, code: error?.code })
        }
        return response
      }
      const reply = await send(provider + '-' + scenario).finally(() => { globalThis.fetch = network })
      const info = await f.request(actor, 'agent/runs/' + reply.runId)
      const after = await f.request(actor, 'agent/settings')
      const call = db.prepare('SELECT subject, state, reserved FROM agent_model_calls WHERE runId=?').get(reply.runId)
      assert.equal(call.subject, actor.id)
      assert.equal(call.reserved, 0)
      if (low) {
        assert.equal(before.remainingQuota, 1)
        assert.equal(reply.status, 'failed')
        assert.equal(call.state, 'rejected')
        assert.equal(after.remainingQuota, 1)
        assert.equal(after.usedTokens, 0)
        if (scenario === 'default') {
          assert.deepEqual(attempts, [{ status: 403, code: 'insufficient_user_quota' }])
          console.log('Pi floor 1, gateway refused', attempts[0], 'run', info.errorCode, 'Quota still 1')
          return
        }
        assert.equal(info.errorCode, 'quota_exhausted')
        assert.equal(attempts.length, 0)
        console.log('Pi floor', Math.max(5, floor), 'gateway calls 0, Quota still 1')
        if (scenario !== 'media') return
        // Fund only the first Pi turn. The subsequent tool must check the remaining Quota again.
        await f.request(f.admin, path, { ...update, version: account.version, operationId: 'media-guard', quotaDelta: floor - 1 })
        await checkMedia('pdf', pdf)
      } else {
        assert.equal(reply.status, 'sent', reply.text)
        assert.equal(reply.text, 'ok')
        assert.equal(call.state, 'settled')
        assert.equal(info.totalTokens, 30)
        assert.equal(after.usedTokens - before.usedTokens, info.totalTokens)
        assert.equal(before.remainingQuota - after.remainingQuota, log.quota)
        console.log('Pi', provider, 'first token ms', info.firstTokenMs, 'raw tokens', info.totalTokens, 'Quota', log.quota)
        await checkMedia('png', png)
        await checkMedia('pdf', pdf)
      }
    } finally {
      f.chat.close()
      await agent.close()
      f.services.files.close()
      directory.remove()
    }
  }
  await agentCall('openai')
  await agentCall('anthropic')
  await agentCall('openai', 'default')
  await agentCall('openai', 'model-floor')
  await agentCall('openai', 'media')
  process.env.NEW_API_MIN_QUOTA = '1'
  async function memberCalls() {
    const catalog = process.env.MODEL_CATALOG
    const pricing = await (await fetch(origin + '/api/pricing')).json()
    const priced = discoverModels(pricing, undefined, status.quota_per_unit).find(entry => entry.id === model)
    assert.ok(priced?.cost?.output > 0)
    process.env.MODEL_CATALOG = JSON.stringify([priced])
    const f = fixture()
    const directory = mkdtempDisposableSync(join(import.meta.dirname, '.probe-member-'))
    f.services.dir = directory.path
    const agent = createAgent(f.services, f.app, openNewApi)
    f.services.respond = agent.respond
    const network = globalThis.fetch
    try {
      enroll(f.db, f.alice.id)
      const membership = membershipPolicy(f.db, [model])
      const free = membership.plans[0]
      Object.assign(free, { dailyTokens: null, dailyBudgetMicros: 100000 })
      f.db.prepare('INSERT INTO membership_policy VALUES (1,?)').run(JSON.stringify(membership))
      const room = f.chat.main(f.alice)
      const settings = () => f.request(f.alice, 'agent/settings')
      async function send(id) {
        f.chat.send(f.alice, room, { text: 'hello', clientMessageId: id })
        const started = performance.now()
        let reply
        do {
          await delay(20)
          reply = (await f.messages(room)).at(-1)
        } while (reply.status === 'streaming' && performance.now() - started < 15000)
        return reply
      }
      assert.equal((await settings()).remainingQuota, null)
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM new_api_accounts').get().n, 0)
      let grants = 0
      globalThis.fetch = async (url, options) => {
        const response = await network(url, options)
        if (url === origin + '/api/user/manage' && ++grants === 1) {
          await response.body.cancel()
          return new Response('', { headers: response.headers })
        }
        return response
      }
      assert.equal((await send('torn')).status, 'failed')
      assert.equal((await settings()).daily.reservedTokens, 0)
      for (const id of ['recovered', 'next']) {
        const reply = await send(id)
        assert.equal(reply.status, 'sent', reply.text)
        assert.equal(reply.text, 'ok')
      }
      const after = await settings()
      assert.equal(grants, 1)
      assert.equal(after.daily.usedTokens, 60)
      assert.equal(after.daily.usedMicros, 2 * log.quota * 1_000_000 / status.quota_per_unit)
      assert.equal(after.remainingQuota, free.dailyBudgetMicros * status.quota_per_unit / 1_000_000 - 2 * log.quota)
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM agent_policies').get().n, 0)
      console.log('Enrolled member, real pricing and lost grant receipt recovered, requests 2, quota grants', grants)
    } finally {
      globalThis.fetch = network
      process.env.MODEL_CATALOG = catalog
      f.chat.close()
      await agent.close()
      f.db.close()
      directory.remove()
    }
  }
  await memberCalls()
  assert.equal((await relay('hello', apiKey, 'gpt-4o')).ok, false)
  for (const error of ['429', '503']) {
    const failure = await relay(error)
    assert.ok(!failure.ok)
    await failure.text()
    console.log('upstream', error, 'gateway HTTP', failure.status, 'balance', await gateway.balance(subject))
  }
  const partial = await relay('cancel')
  assert.ok(partial.ok)
  const reader = partial.body.getReader()
  await reader.read()
  await reader.cancel()
  await delay(1000)
  const canceled = await admin('/log/?type=2&request_id=' + partial.headers.get('X-Oneapi-Request-Id'), root)
  console.log('cancel, logs', canceled.total, 'quota', canceled.items[0]?.quota, 'balance', await gateway.balance(subject))

  const other = { kind: 'community', id: subject.id }
  await gateway.configure(other, { ...policy, operationId: 'other', quotaDelta: 1 })
  const otherKey = (await gateway.credentials(other, model)).apiKey
  assert.ok(otherKey !== apiKey)
  const low = await Promise.all([relay('low', otherKey), relay('low', otherKey)])
  await Promise.all(low.map(r => r.text()))
  console.log('one quota concurrent HTTP status', low.map(r => r.status), 'balance', await gateway.balance(other))
  assert.ok((await gateway.balance(subject)) > 0)
  const revoked = { ...policy, operationId: 'revoke-model', allowedModels: ['gpt-4o'], quotaDelta: 0 }
  await gateway.configure(subject, revoked)
  await assert.rejects(gateway.credentials(subject, model))
  assert.equal((await relay('hello')).ok, false)
  await gateway.configure(subject, { ...policy, operationId: 'subtract', quotaDelta: -await gateway.balance(subject) })
  assert.equal(await gateway.balance(subject), 0)
  await assert.rejects(gateway.credentials(subject, model), /额度不足/)
  const denied = await Promise.all([relay('zero'), relay('zero')])
  assert.ok(denied.every(r => !r.ok))
  console.log('zero balance concurrent HTTP status', denied.map(r => r.status))
  await gateway.configure(subject, { ...policy, operationId: 'disable', enabled: false })
  await assert.rejects(gateway.credentials(subject, model))
  assert.equal((await relay('hello')).status, 401)
  await gateway.configure(subject, { ...policy, operationId: 'restore', quotaDelta: 0 })
  const restored = (await gateway.credentials(subject, model)).apiKey
  assert.ok(restored !== apiKey)
  assert.equal((await relay('hello')).status, 401)
  const resumed = await relay('hello', restored)
  assert.ok(resumed.ok)
  await resumed.text()
  console.log('subtraction, model restriction, disable and key revocation verified')

  // Lose the body after New API committed the adjustment. Preserve its response headers.
  const before = await gateway.balance(subject)
  const interrupted = { ...policy, operationId: 'interrupted', quotaDelta: 17 }
  const network = globalThis.fetch
  const loseAdjustmentBody = async (url, options) => {
    const response = await network(url, options)
    if (url !== origin + '/api/user/manage') return response
    await response.body.cancel()
    return new Response('', { headers: response.headers })
  }
  globalThis.fetch = loseAdjustmentBody
  try {
    await assert.rejects(gateway.configure(subject, interrupted), /待核对/)
  } finally {
    globalThis.fetch = network
  }
  await assert.rejects(gateway.credentials(subject, model))
  await openNewApi(db).configure(subject, interrupted)
  assert.equal(await gateway.balance(subject), before + 17)
  assert.ok((await gateway.credentials(subject, model)).apiKey === restored)
  console.log('confirmed interrupted quota write from the shadow account log')

  compose('stop', 'new-api')
  assert.equal(await gateway.balance(subject), null)
  await assert.rejects(gateway.credentials(subject, model))
  compose('run', '--rm', '--no-deps', 'snapshot')
  override = override.replace('127.0.0.1::3000', address + ':3000')
    .replace('    ports:', '    volumes: ["restored:/data"]\n    ports:')
  compose('up', '-d', '--wait', '--wait-timeout', '40', '--no-deps', '--force-recreate', 'new-api')
  assert.equal(await gateway.balance(subject), before + 17)
  const afterRestore = await relay('hello', restored)
  assert.ok(afterRestore.ok && (await afterRestore.text()).includes('[DONE]'))
  console.log('gateway outage and cold restore to a new volume verified')

  // A shorter request to the same gateway can pass precharge even with just one unit.
  await gateway.configure(other, { ...policy, operationId: 'single', quotaDelta: 1 - await gateway.balance(other) })
  assert.equal(await gateway.balance(other), 1)
  const single = await relay('low', otherKey)
  assert.equal(single.status, 200)
  await single.text()
  assert.equal(await gateway.balance(other), 1 - log.quota)
  console.log('direct gateway, one Quota, one short request charged', log.quota, 'balance', 1 - log.quota)

  const f = fixture(db)
  createAccounts(f.services, f.app, openNewApi)
  try {
    const payer = { id: f.bob.id, kind: 'user' }
    const key = (await gateway.credentials(payer, model)).apiKey
    const path = 'admin/model-accounts/' + payer.id
    const prior = (await f.request(f.admin, 'admin/model-accounts')).accounts.find(row => row.id === payer.id)
    const grant = { ...policy, operationId: 'torn-admin', quotaDelta: 17, version: prior.version, monthlyTokens: prior.monthlyTokens }
    globalThis.fetch = loseAdjustmentBody
    await f.request(f.admin, path, grant, 503).finally(() => { globalThis.fetch = network })
    const stop = { ...grant, enabled: false, quotaDelta: 0, operationId: 'revoke-admin' }
    const revoked = await f.request(f.admin, path, stop)
    assert.equal(revoked.enabled, false)
    assert.equal(revoked.remainingQuota, prior.remainingQuota + 17)
    assert.equal((await relay('revoked', key)).status, 401)
    assert.deepEqual(await f.request(f.admin, path, grant), revoked)
    assert.deepEqual(await f.request(f.admin, path, grant), revoked)
    await assert.rejects(gateway.credentials(payer, model))
    assert.equal(await gateway.balance(payer), prior.remainingQuota + 17)
    console.log('Hono torn +17 adjustment, revoked key HTTP 401, confirmed twice, balance', revoked.remainingQuota)
  } finally {
    f.chat.close()
  }
} finally {
  db.close()
  compose('down', '--volumes', '--timeout', '2')
}
