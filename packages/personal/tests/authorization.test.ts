import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApplication } from '../../../apps/server/application.ts'
import { jsonPost, type Message } from '../../contracts/index.ts'
import type { Dashboard } from '../types.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function setup(modules: string) {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('MODULES', modules)
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  vi.stubEnv('MODEL_PROVIDER', 'development')
  vi.stubEnv('MODEL_ID', '')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_GATEWAY', '')
  const dir = mkdtempDisposableSync(join(import.meta.dirname, '.test-'))
  onTestFinished(() => dir.remove())
  const { app, services, close } = await createApplication(dir.path, false)
  onTestFinished(close)
  async function login(email = 'user1@example.test') {
    const response = await app.request('/api/login', jsonPost({ email, password: '123qwe' }))
    expect(response.status).toBe(200)
    const { user } = await response.json()
    const headers = { cookie: response.headers.getSetCookie()[0].split(';')[0], origin: 'http://localhost',
      'Content-Type': 'application/json', 'X-Expected-User': user.id }
    async function request(path: string, body?: object) {
      const result = await app.request(path, { ...(body && jsonPost(body)), headers })
      expect(result.status, path).toBe(200)
      return result.json()
    }
    async function pause(path: string, body: object) {
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      const writer = stream.writable.getWriter()
      const options = { headers, method: 'POST', body: stream.readable, duplex: 'half' }
      const pending = app.request(path, options)
      // Backpressure releases only after authentication and the handler's first read.
      await writer.write(new TextEncoder().encode(JSON.stringify(body)))
      return async () => {
        await writer.close()
        return (await pending).status
      }
    }
    return { user, headers, request, pause, dashboard: (): Promise<Dashboard> => request('/api/personal') }
  }
  return { app, db: services.db, login }
}

const memory = { action: 'memory', text: '我喜欢安静的书店', requestId: 'first' }
const templates = ['empty', 'community']

test.each(templates)('%s rejects personal commands and profile changes after logout during upload', async modules => {
  const { app, login } = await setup(modules)
  const a = await login()
  const b = await login()
  const before = await b.dashboard()
  const finish = await a.pause('/api/personal', memory)
  const profile = await a.pause('/api/profile', { ...before.profile, nickname: '已退出' })
  await a.request('/api/logout', {})
  expect((await app.request('/api/me', { headers: a.headers })).status).toBe(401)
  const status = [await finish(), await profile()]
  const after = await b.dashboard()
  expect({ status, memories: after.memories, profile: after.profile }).toEqual({ status: [401, 401], memories: [], profile: before.profile })
  await b.request('/api/personal', memory)
  expect((await b.dashboard()).memories).toHaveLength(1)
})

test('a session expiring during upload cannot replay a prior command or delete a memory', async () => {
  const { login } = await setup('empty')
  const a = await login()
  const target = await a.request('/api/personal', memory)
  const replay = await a.pause('/api/personal', memory)
  const remove = await a.pause('/api/personal', { action: 'forget', requestId: 'delete', target })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 8 * 86_400_000)
  const status = [await replay(), await remove()]
  vi.useRealTimers()
  expect(status).toEqual([401, 401])
  expect((await a.dashboard()).memories).toHaveLength(1)
})

test('the session must still belong to the authenticated user at commit', async () => {
  const { db, login } = await setup('empty')
  const original = await login()
  const other = await login('user2@example.test')
  const finish = await original.pause('/api/personal', memory)
  db.prepare('UPDATE auth_session SET userId=? WHERE userId=?').run(other.user.id, original.user.id)
  expect(await finish()).toBe(401)
  expect(db.prepare("SELECT count(*) AS n FROM personal_entries WHERE kind='memory'").get()?.n).toBe(0)
})

test.each(templates)('%s honors only explicit forgetting while the model is disabled', async modules => {
  const { db, login } = await setup(modules)
  const member = await login()
  const admin = await login('admin@example.test')
  await member.request('/api/personal', memory)
  const room = await member.request('/api/conversations', { kind: 'main' })
  const path = '/api/conversations/' + room.id + '/messages'
  await admin.request('/api/admin/model-accounts/' + member.user.id, {
    enabled: false, version: 0, monthlyTokens: null, allowedModels: ['faux-1'], operationId: 'disable',
  })
  expect(await member.request('/api/agent/settings')).toMatchObject({ enabled: false })
  async function reply(messagesPath = path) {
    return vi.waitFor(async () => {
      const messages: Message[] = await member.request(messagesPath)
      const last = messages.at(-1)!
      expect(last.sender.kind).toBe('agent')
      expect(last.status).not.toBe('streaming')
      return last
    })
  }
  await member.request(path, { text: '记住我喜欢上午场', clientMessageId: 'save' })
  expect((await reply()).status).toBe('failed')
  const draft = { text: '忘记安静的书店', clientMessageId: 'forget' }
  const delegateId = 'agent:' + member.user.id
  const group = await member.request('/api/conversations', { kind: 'group', delegateId })
  const groupPath = '/api/conversations/' + group.id + '/messages'
  await member.request(groupPath, { ...draft, mentions: [delegateId] })
  expect((await reply(groupPath)).status).toBe('failed')
  expect((await member.dashboard()).memories.map(m => m.text)).toEqual([memory.text])
  await member.request(path, draft)
  const deleted = await reply()
  expect(deleted.status).toBe('sent')
  expect(deleted.text).not.toContain('安静')
  expect((await member.dashboard()).memories).toEqual([])
  await member.request(path, { text: '忘记还在等待提取的偏好', clientMessageId: 'pending' })
  expect((await reply()).status).toBe('sent')
  await member.request('/api/personal', { ...memory, requestId: 'opt-in' })
  await member.request(path, draft)
  await member.request('/api/runs/' + deleted.runId + '/retry', { clientRequestId: 'retry' })
  expect((await reply()).status).toBe('sent')
  expect((await member.dashboard()).memories.map(m => m.text)).toEqual([memory.text])
  await member.request('/api/conversations/' + room.id + '/context', {
    version: 0, historyLimit: 48, memoryEnabled: false, boundary: 'keep',
  })
  await member.request(path, { text: '请帮我忘掉安静的书店', clientMessageId: 'paused' })
  expect((await reply()).status).toBe('sent')
  expect((await member.dashboard()).memories).toEqual([])
  expect(db.prepare('SELECT count(*) AS n FROM agent_model_calls').get()?.n).toBe(0)
})
