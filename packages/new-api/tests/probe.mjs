// Run from the project root with node --import tsx packages/new-api/tests/probe.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openNewApi } from '../index.ts'

const secret = () => randomBytes(32).toString('hex')
const project = 'vb-new-api-test-' + randomBytes(6).toString('hex')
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
  upstream:
    image: node:24-bookworm-slim
    command: ["node", "/provider.mjs"]
    networks: [gateway]
    volumes:
      - ./packages/new-api/tests/provider.mjs:/provider.mjs:ro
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
    MODEL_GATEWAY: 'new-api', NEW_API_URL: origin, NEW_API_ADMIN_TOKEN: pat.token, NEW_API_ENCRYPTION_KEY: secret(),
  })
  delete process.env.NEW_API_PREVIOUS_ENCRYPTION_KEY
  const gateway = openNewApi(db)
  const subject = { kind: 'user', id: 'one' }
  const policy = { enabled: true, allowedModels: [model], operationId: 'grant', quotaDelta: 100000 }
  await Promise.all([gateway.configure(subject, policy), gateway.configure(subject, policy)])
  await openNewApi(db).configure(subject, policy)
  assert.equal(await gateway.balance(subject), 100000)
  const receipt = db.prepare('SELECT request_id FROM new_api_operations').get()
  assert.ok(receipt.request_id)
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
  console.log('SSE, token count, request ID and log verified, charged quota', log.quota)
  assert.equal((await relay('hello', apiKey, 'gpt-4o')).ok, false)
  await gateway.configure(subject, { ...policy, operationId: 'subtract', quotaDelta: -remaining })
  assert.equal(await gateway.balance(subject), 0)
  await assert.rejects(gateway.credentials(subject, model), /额度不足/)
  const denied = await Promise.all([relay('zero'), relay('zero')])
  assert.ok(denied.every(r => !r.ok))
  console.log('zero balance concurrent HTTP status', denied.map(r => r.status))
  await gateway.configure(subject, { ...policy, operationId: 'disable', enabled: false })
  await assert.rejects(gateway.credentials(subject, model))
  assert.equal((await relay('hello')).status, 401)
  console.log('subtraction, model restriction, disable and key revocation verified')
} finally {
  db.close()
  compose('down', '--volumes', '--timeout', '2')
}
