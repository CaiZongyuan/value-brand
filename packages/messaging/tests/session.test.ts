import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { Conversation, Message, SyncPage } from '../../contracts/index.ts'
import { host } from '../../devices/tests/host.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function setup() {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  const server = await host()
  onTestFinished(server.close)
  const { app, chat, login } = server
  const device = await login()
  const other = await login()
  const main = '/api/conversations/' + chat.main(device.user)

  async function request<T>(path: string, data?: unknown): Promise<T> {
    const response = await app.request(path, {
      method: data === undefined ? 'GET' : 'POST', headers: other.headers, body: JSON.stringify(data),
    })
    expect(response.status, path).toBe(200)
    return response.json() as Promise<T>
  }

  async function pause(path: string, data: unknown) {
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stream.writable.getWriter()
    const options = { method: 'POST', headers: device.headers, body: stream.readable, duplex: 'half' }
    const pending = app.request(path, options)
    // Backpressure releases the write only once the authenticated handler starts reading.
    await writer.write(new TextEncoder().encode(JSON.stringify(data)))
    return async () => {
      await writer.close()
      return pending
    }
  }

  async function logout() {
    const headers = { cookie: device.cookie.split(';')[0], origin: 'http://localhost', 'X-Expected-User': device.user.id }
    const response = await app.request('/api/logout', { method: 'POST', headers })
    expect(response.status).toBe(200)
  }
  return { main, server, user: device.user, request, pause, logout }
}

const draft = { clientMessageId: 'one', text: '周末看展' }

it('rejects a send completed after logout before writing, notifying or waking the assistant', async () => {
  const { main, server, request, pause, logout } = await setup()
  const messages = main + '/messages'
  const { cursor } = await request<SyncPage>('/api/sync')
  const finish = await pause(messages, draft)
  await logout()
  const response = await finish()
  expect({
    status: response.status,
    messages: (await request<Message[]>(messages)).length,
    notifications: (await request<SyncPage>('/api/sync?after=' + cursor)).changes.length,
    wakes: server.runs.length,
  }).toEqual({ status: 401, messages: 0, notifications: 0, wakes: 0 })
  expect(await request(messages, draft)).toMatchObject({ seq: 1 })
  expect(server.runs).toHaveLength(1)
})

it('withholds replays, receipts and regeneration from a session revoked mid-request', async () => {
  const { main, server, request, pause, logout } = await setup()
  const messages = main + '/messages'
  const sent = await request(messages, draft)
  const key = { clientMessageId: draft.clientMessageId }
  const receipt = main + '/message-receipt'
  const [, reply] = await request<Message[]>(messages)
  const replay = await pause(messages, draft)
  const recover = await pause(receipt, key)
  const retry = await pause('/api/runs/' + reply.runId + '/retry', { clientRequestId: 'redo' })
  await logout()
  for (const finish of [replay, recover, retry]) {
    const response = await finish()
    expect.soft(response.status).toBe(401)
    expect.soft(await response.json()).toEqual({ error: '请重新登录' })
  }
  expect(await request(receipt, key)).toEqual(sent)
  expect(server.runs).toHaveLength(1)
})

it('rejects delayed group messages, invitations and collaboration without notifying other people', async () => {
  const { user, server, request, pause, logout } = await setup()
  const peer = await server.login('user2@example.test')
  const group = { kind: 'group', delegateId: 'agent:' + user.id, memberIds: ['agent:events'] }
  const { id } = await request<Conversation>('/api/conversations', group)
  const room = '/api/conversations/' + id
  const { cursor } = await request<SyncPage>('/api/sync')
  const create = await pause('/api/conversations', { ...group, firstMessage: '欢迎加入' })
  const invite = await pause(room + '/invite', { memberIds: [peer.user.id] })
  const mention = await pause(room + '/messages', { ...draft, mentions: [group.delegateId] })
  const collaborate = await pause(room + '/collaborations', {
    clientRequestId: 'plan', agentIds: [group.delegateId, 'agent:events'], text: draft.text,
  })
  await logout()
  for (const finish of [create, invite, mention, collaborate]) expect.soft((await finish()).status).toBe(401)
  expect(await request(room + '/messages')).toEqual([])
  expect((await request<SyncPage>('/api/sync?after=' + cursor)).changes).toEqual([])
  const updates = await server.app.request('/api/sync', { headers: peer.headers })
  expect(await updates.json()).toMatchObject({ changes: [] })
  expect(server.runs).toHaveLength(0)
})

it('rejects a local app message when the session expires during upload', async () => {
  const { main, request, pause } = await setup()
  const finish = await pause(main + '/messages?localApp=1', draft)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 8 * 86_400_000)
  const response = await finish()
  vi.useRealTimers()
  expect(response.status).toBe(401)
  expect(await request(main + '/messages')).toEqual([])
})
