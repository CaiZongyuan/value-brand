import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { Centrifuge, State } from 'centrifuge'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../../packages/auth/testing.ts'

const config = realpathSync(new URL('./config.json', import.meta.url))

afterEach(() => vi.unstubAllEnvs())

test('个人频道由服务端订阅，客户端无法直接发布、查询设备或订阅其他账号', () => {
  const { client, channel, http_api } = JSON.parse(readFileSync(config, 'utf8'))
  expect(client.subscribe_to_user_personal_channel).toEqual({
    enabled: true, personal_channel_namespace: 'personal', single_connection: false,
  })
  expect(channel.namespaces).toEqual([{
    name: 'personal', presence: true,
    allow_subscribe_for_client: false, allow_user_limited_channels: false,
    allow_presence_for_client: false, allow_presence_for_subscriber: false,
    allow_publish_for_client: false, allow_publish_for_subscriber: false,
  }])
  expect(http_api.insecure).toBe(false)
  expect(client.allowed_origins).not.toContain('*')
})

// CENTRIFUGO_TEST_DOCKER=1 runs the real SDK against a private, ephemeral instance.
test.runIf(process.env.CENTRIFUGO_TEST_DOCKER === '1')('四会话定向发布、拒绝越权、按设备断开及离线补拉', async () => {
  const key = randomBytes(32).toString('hex')
  const secret = randomBytes(32).toString('hex')
  function docker(...args: string[]) {
    return execFileSync('docker', args, {
      encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY: secret, CENTRIFUGO_HTTP_API_KEY: key },
    }).trim()
  }
  const container = docker('run', '--rm', '-d', '-p', '127.0.0.1::8000', '-v', config + ':/centrifugo/config.json:ro',
    '-e', 'CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY', '-e', 'CENTRIFUGO_HTTP_API_KEY',
    'centrifugo/centrifugo:v6.10.6', 'centrifugo', '-c', '/centrifugo/config.json')
  onTestFinished(() => { docker('rm', '-f', container) })
  const address = docker('port', container, '8000/tcp')
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', randomBytes(32).toString('hex'))
  vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', secret)
  vi.stubEnv('CENTRIFUGO_API_KEY', key)
  vi.stubEnv('CENTRIFUGO_API_URL', 'http://' + address)
  const { app, auth, login, notify, close, db } = await testServer()
  onTestFinished(close)
  auth.start()
  async function connect(email: string) {
    const { user, headers } = await login(email)
    const client = new Centrifuge('ws://' + address + '/connection/websocket', {
      getToken: async () => {
        const res = await app.request('/api/realtime/token', { headers })
        if (!res.ok) throw new Error('获取连接令牌失败')
        return (await res.json()).token
      },
    })
    const events: unknown[] = []
    client.on('publication', ({ channel, data }) => events.push({ channel, data }))
    onTestFinished(() => client.disconnect())
    client.connect()
    await client.ready(8000)
    return { client, user, headers, events }
  }
  const web = await connect('user1@example.test')
  const phone = await connect('user1@example.test')
  const other = await connect('user2@example.test')
  const admin = await connect('admin@example.test')
  const channel = 'personal:#' + web.user.id
  const denied = other.client.newSubscription(channel)
  const unsubscribed = vi.fn()
  denied.on('unsubscribed', unsubscribed)
  denied.subscribe()
  await expect(denied.ready(2000)).rejects.toMatchObject({ code: 7 })
  expect(unsubscribed).toHaveBeenCalledWith(expect.objectContaining({ code: 103 }))
  await expect(web.client.publish(channel, { seq: 999 })).rejects.toMatchObject({ code: 103 })
  await expect(web.client.presence(channel)).rejects.toMatchObject({ code: 103 })
  notify(web.user.id, 'message', 'room-id')
  await vi.waitFor(() => {
    expect(web.events).toEqual([{ channel, data: { seq: 1 } }])
    expect(phone.events).toEqual(web.events)
  }, { timeout: 5000 })
  const logout = await app.request('/api/logout', { method: 'POST', headers: web.headers })
  expect(logout.ok).toBe(true)
  await vi.waitFor(() => expect(web.client.state).toBe(State.Disconnected), { timeout: 5000 })
  expect(phone.client.state).toBe(State.Connected)
  notify(phone.user.id, 'message', 'another')
  await vi.waitFor(() => expect(phone.events).toHaveLength(2), { timeout: 5000 })
  expect(web.events).toHaveLength(1)
  expect(other.events).toEqual([])
  expect(admin.events).toEqual([])

  docker('pause', container)
  try {
    notify(phone.user.id, 'message', 'offline')
    const page = await app.request('/api/sync?after=2', { headers: phone.headers })
    expect(await page.json()).toEqual({ changes: [{ seq: 3, kind: 'message', key: 'offline' }], cursor: 3, more: false })
    await vi.waitFor(() => expect(db.prepare('SELECT attempts FROM auth_outbox WHERE seq=3').get()?.attempts).toBe(1),
      { timeout: 5000 })
  } finally {
    docker('unpause', container)
  }
  await vi.waitFor(() => {
    expect(db.prepare('SELECT * FROM auth_outbox').all()).toEqual([])
    expect(phone.events).toContainEqual({ channel, data: { seq: 3 } })
  }, { timeout: 6000 })
}, 60_000)
