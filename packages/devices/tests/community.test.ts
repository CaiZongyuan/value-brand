import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAgent } from '../../agent/index.ts'
import {
  ticketScope, type CommunityDevicesPage, type PairedDevice, type Pairing, type TicketJob,
} from '../../contracts/community-device.ts'
import type { Conversation, Message, SyncPage } from '../../contracts/index.ts'
import { openCommunityDevice } from '../../device-client/community.ts'
import { host } from './host.ts'

const grant = { ...ticketScope, name: '值班电脑', account: 'box-office', eventId: 'gallery' }
const question = { text: '周六还有三张票吗？', clientMessageId: 'check', mentions: ['agent:events'] }
const adminPath = 'community/admin/devices'
const devicePath = 'community-device/'
let server: Awaited<ReturnType<typeof host>>
let directory: ReturnType<typeof mkdtempDisposableSync>
let database: string

beforeEach(async () => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  directory = mkdtempDisposableSync(join(import.meta.dirname, '.community-'))
  database = join(directory.path, 'host.sqlite')
  server = await host(database, true)
})
afterEach(() => {
  if (server?.db.isOpen) server.close()
  directory?.remove()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function client(token: string) {
  return async function request<T>(path: string, data?: unknown, status = 200) {
    const res = await server.app.request('/api/' + path, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      method: data === undefined ? 'GET' : 'POST', body: JSON.stringify(data),
    })
    const json = await res.json()
    expect(res.status, path + ' ' + JSON.stringify(json)).toBe(status)
    return json as T
  }
}

async function setup() {
  const admin = client((await server.login('admin@example.test')).token)
  const member = await server.login()
  const user = client(member.token)
  const { id } = await user<Conversation>('conversations', {
    kind: 'group', delegateId: 'agent:' + member.user.id, memberIds: question.mentions,
  })
  const room = 'conversations/' + id
  const messages = room + '/messages'
  const history = () => user<Message[]>(messages)
  const page = () => admin<CommunityDevicesPage>(adminPath)
  async function pair(eventId = 'gallery') {
    const { code } = await admin<Pairing>(adminPath, { ...grant, eventId })
    const token = 'cd_' + randomBytes(32).toString('base64url')
    const request = client(token)
    const input = { code, token, account: grant.account }
    const paired = await request<PairedDevice>(devicePath + 'pair', input)
    const claim = async () => (await request<{ job: TicketJob | null }>(devicePath + 'claim', {})).job
    const change = async (action: string, version = 2, status = 200) =>
      admin(adminPath + '/' + paired.deviceId, { action, version }, status)
    return { paired, input, request, claim, change }
  }
  return { admin, user, member, room, messages, history, pair, page }
}

function lease({ runId, lease }: TicketJob) {
  return { runId, lease }
}

it('requires an admin and one-time pairing, rejects scope substitution and survives logout independently', async () => {
  const { admin, user, messages, pair, page } = await setup()
  await user(adminPath, undefined, 403)
  await user(adminPath, grant, 403)
  await admin(adminPath, { ...grant, agentId: 'agent:ops' }, 400)
  await admin(adminPath, { ...grant, tool: 'read_webpage' }, 400)
  await admin(adminPath, { ...grant, data: 'internal' }, 400)
  await admin(adminPath, { ...grant, communityId: 'another' }, 400)
  await admin(adminPath, { ...grant, eventId: 'unknown' }, 409)
  const { request, input, paired, claim } = await pair()
  const other = await pair('tea')
  expect(await request(devicePath + 'pair', input)).toEqual(paired)
  await request(devicePath + 'pair', { ...input, token: other.input.token }, 409)
  await request(devicePath + 'pair', { ...input, account: 'different' }, 403)
  await admin(adminPath, { ...grant, account: 'different' }, 409)
  await admin(devicePath + 'claim', {}, 401)
  await request('devices', undefined, 401)
  await request(adminPath, undefined, 401)
  expect(JSON.stringify(await page())).not.toMatch(new RegExp(input.token + '|' + input.code))
  expect(JSON.stringify(server.db.prepare('SELECT * FROM community_devices').all())).not.toContain(input.token)
  const personal = await admin<{ id: string }>('devices/register', { platform: 'desktop', name: 'Personal', tools: [] })
  await admin('logout', {})
  expect(server.db.prepare('SELECT * FROM device_registrations WHERE id=?').get(personal.id)).toBeUndefined()
  await admin(adminPath, undefined, 401)
  await user(messages, question)
  expect(await other.claim()).toBeNull()
  const job = (await claim())!
  expect(job).toMatchObject({ ...ticketScope, communityId: server.instanceId, eventId: grant.eventId, deviceId: paired.deviceId })
  expect(await claim()).toEqual(job)
  await other.request(devicePath + 'ping', lease(job), 409)
  await other.request(devicePath + 'receipt', { ...lease(job), result: { remaining: 2 } }, 409)
  await request(devicePath + 'receipt', { ...lease(job), result: { remaining: 2, text: 'private' } }, 400)
  expect(server.runs).toHaveLength(0)
})

it('executes one authenticated HTTP lookup on the paired client and meters the two group wakes independently', async () => {
  const { admin, user, member, messages, history } = await setup()
  const otherLogin = client((await server.login()).token)
  const { code } = await admin<Pairing>(adminPath, grant)
  const personal = await user<{ id: string }>('devices/register', { name: '我的电脑', platform: 'desktop', tools: ['device_time'] })
  await admin('logout', {})
  const requests: unknown[] = []
  const external = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers['idempotency-key']])
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ remaining: 6, private: '票务内部备注' }))
  })
  await new Promise<void>(resolve => external.listen(0, '127.0.0.1', resolve))
  const address = external.address()
  if (!address || typeof address === 'string') throw new Error('test site not listening')
  const config = {
    account: grant.account, ticketsToken: 'community-only', server: 'https://community.test',
    stateFile: join(directory.path, 'client.sqlite'), ticketsUrl: 'http://127.0.0.1:' + address.port + '/seats',
  }
  let dropped = false
  const send: typeof fetch = async (input, init) => {
    const response = await server.app.request(String(input), init)
    if (String(input).endsWith('/receipt') && !dropped) {
      dropped = true
      throw new Error('lost response')
    }
    return response
  }
  const prompts: string[] = []
  const http = fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!String(url).startsWith('http://127.0.0.1:9999/v1')) return http(url, init)
    const body = String(init.body)
    prompts.push(body)
    const content = body.includes('社群票务查票回执') ? '还有六张票，够三人。' : '请以活动助手查票为准。'
    const chunk = { id: 'completion', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
    const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  vi.stubEnv('MODEL_ID', 'test')
  vi.stubEnv('MODEL_API_KEY', '')
  server.services.dir = directory.path
  server.services.personal.context = () => ({ instructions: '私人记忆标记', tools: [] })
  const agent = createAgent(server.services)
  server.services.respond = agent.respond
  let worker = openCommunityDevice(config, send)
  try {
    await worker.pair(code)
    await user(messages, { text: '三点后', clientMessageId: 'silent' })
    expect(await worker.poll()).toBeNull()
    const draft = { ...question, mentions: [...question.mentions, 'agent:' + member.user.id] }
    const source = await user<Message>(messages, draft)
    expect(await user(messages, draft)).toEqual(source)
    await expect.poll(async () => (await history()).filter(m => m.runId && m.status === 'sent').length).toBe(1)
    expect(prompts).toHaveLength(1)
    expect(requests).toHaveLength(0)
    expect(await user('devices/' + personal.id + '/claim', {})).toEqual({ job: null })
    const waiting = (await history()).find(m => m.sender.id === ticketScope.agentId)!
    expect(waiting.text).toBe('等待设备…')
    const cursor = (await otherLogin<SyncPage>('sync')).cursor
    await expect(worker.poll()).rejects.toThrow('lost response')
    worker.close()
    worker = openCommunityDevice(config, send)
    expect(await worker.poll()).toEqual({ late: false })
    expect(await worker.poll()).toBeNull()
    await expect.poll(async () => (await history()).find(m => m.id === waiting.id)?.status).toBe('sent')
    const results = await history()
    const latest = await user<SyncPage>('sync')
    const catchUp = await otherLogin<SyncPage>('sync?compact=1&after=' + cursor)
    expect(catchUp.cursor).toBe(latest.cursor)
    expect(catchUp.changes).toContainEqual(expect.objectContaining({ kind: 'conversation', key: source.conversationId }))
    expect(await otherLogin(messages)).toEqual(results)
    expect(await otherLogin(messages + '?q=community-only')).toEqual([])
    expect(results.filter(m => m.replyTo === source.id)).toHaveLength(2)
    expect(results.find(m => m.id === waiting.id)?.text).toBe('还有六张票，够三人。')
    expect(requests).toEqual([['GET', '/seats?eventId=gallery', 'Bearer community-only', waiting.runId]])
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toContain('社群票务查票回执')
    expect(JSON.parse(prompts[1]).messages.at(-1).content).toContain('"remaining":6')
    expect(JSON.stringify([prompts, results])).not.toMatch(/票务内部备注|私人记忆标记|community-only|box-office|礼宾台/)
    expect(server.db.prepare('SELECT subject,totalTokens FROM agent_model_calls ORDER BY id').all()).toEqual([
      { subject: member.user.id, totalTokens: 30 }, { subject: 'community', totalTokens: 30 },
    ])
  } finally {
    worker.close()
    external.close()
    await agent.close()
  }
})

it('checks the grant again after receiving a result, including when the model is still replying', async () => {
  const { user, messages, pair, history } = await setup()
  const { request, claim, change } = await pair()
  let publish!: (value: string) => void
  let complete!: (value: string) => void
  let cancelled!: AbortSignal
  server.services.respond = (_, partial, signal) => new Promise(resolve => {
    publish = partial
    complete = resolve
    cancelled = signal
  })
  await user(messages, question)
  const job = (await claim())!
  expect(await request(devicePath + 'receipt', { ...lease(job), result: { remaining: 7 } })).toEqual({ late: false })
  await change('revoke')
  expect(cancelled.aborted).toBe(true)
  publish('迟到片段')
  complete('迟到答复')
  expect((await history())[1]).toMatchObject({ status: 'stopped', text: '' })
})

it('expires unused codes and prevents issuing device work for a poll or a silent ticket mention', async () => {
  const { admin, pair, user, messages, page } = await setup()
  const { code, deviceId } = await admin<Pairing>(adminPath, grant)
  server.db.prepare('UPDATE community_devices SET pairUntil=0 WHERE deviceId=?').run(deviceId)
  await client('')(devicePath + 'pair', { code, token: 'cd_' + 'x'.repeat(43), account: grant.account }, 403)
  const { claim } = await pair()
  await user(messages, { ...question, text: '现场有投票吗？' })
  await user(messages, { text: '@活动助手 查票', clientMessageId: 'silent' })
  expect(await claim()).toBeNull()
  expect((await page()).pending).toEqual([])
  expect(server.runs).toHaveLength(1)
})

it('orders each assistant, releases worker slots while offline, rotates leases and resumes durable backoff across restarts', async () => {
  const { user, pair, history, messages, page } = await setup()
  const first = await pair()
  const second = await pair()
  await user(messages, question)
  await user(messages, { ...question, clientMessageId: 'second' })
  expect((await history()).map(m => m.text)).toEqual([question.text, '等待设备…', question.text, '排队中…'])
  for (let i = 0; i < 4; i++) {
    const { id } = await user<Conversation>('conversations', { kind: 'group', memberIds: question.mentions })
    await user('conversations/' + id + '/messages', question)
  }
  const { id } = await user<Conversation>('conversations', { kind: 'main' })
  await user('conversations/' + id + '/messages', { text: '其他工作', clientMessageId: 'free' })
  expect(server.runs.map(run => run.scope)).toEqual(['private'])
  const job = (await first.claim())!
  const initial = lease(job)
  const renewed = await first.request<{ leaseUntil: number }>(devicePath + 'ping', initial)
  expect(renewed.leaseUntil).toBeGreaterThanOrEqual(job.leaseUntil)
  server.db.prepare('UPDATE community_device_attempts SET leaseUntil=0 WHERE lease=?').run(job.lease)
  await first.request(devicePath + 'ping', initial, 409)
  const replacement = (await second.claim())!
  expect(replacement.runId).toBe(job.runId)
  expect(replacement.lease).not.toBe(job.lease)
  expect(await first.request(devicePath + 'receipt', { ...initial, result: { remaining: 3 } })).toEqual({ late: true })
  const failed = { ...lease(replacement), result: { error: 'unavailable' } }
  expect(await second.request(devicePath + 'receipt', failed)).toEqual({ late: false })
  server.close()
  server = await host(database, true)
  expect(await second.request(devicePath + 'receipt', failed)).toEqual({ late: false })
  expect(server.runs).toHaveLength(0)
  expect((await page()).pending).toHaveLength(5)
  expect(server.db.prepare('SELECT retryAt FROM community_device_jobs WHERE runId=?').get(job.runId)?.retryAt)
    .toBeGreaterThan(Date.now())
  server.db.prepare('UPDATE community_device_jobs SET retryAt=0 WHERE runId=?').run(job.runId)
  const retry = (await second.claim())!
  expect(retry).toMatchObject({ runId: job.runId, attempt: 3 })
  const result = { ...lease(retry), result: { remaining: 4 } }
  await second.request(devicePath + 'receipt', result)
  await second.request(devicePath + 'receipt', result)
  await second.request(devicePath + 'receipt', { ...result, result: { remaining: 5 } }, 409)
  expect(server.runs).toHaveLength(1)
  expect((await history())[1]).toMatchObject({ runId: job.runId, status: 'sent', toolSteps: [{ name: grant.tool, status: 'done' }] })
  expect((await history())[3].text).toBe('等待设备…')
  expect((await page()).receipts).toHaveLength(3)
  server.db.exec('UPDATE community_device_jobs SET deadline=0 WHERE remaining IS NULL')
  server.chat.pump()
  expect((await history())[3]).toMatchObject({ status: 'failed', text: expect.stringContaining('超时') })
  expect(await second.claim()).toBeNull()
})

it.each(['stop', 'remove', 'rejoin', 'revoke', 'pause', 'expiry'])('archives late receipts without publishing after %s', async cause => {
  const { user, room, messages, pair, history, page } = await setup()
  const { request, claim, change, paired } = await pair()
  const bob = await server.login('user2@example.test')
  const peer = client(bob.token)
  async function join() {
    await user(room + '/invite', { memberIds: [bob.user.id] })
    const [invite] = await peer<{ id: string }[]>('invitations')
    await peer('invitations/' + invite.id, { accept: true })
  }
  await join()
  await peer(messages, question)
  const job = (await claim())!
  if (cause === 'stop') await peer('runs/' + job.runId + '/stop', {})
  if (cause === 'remove') await user(room + '/remove', { participantId: ticketScope.agentId })
  if (cause === 'rejoin') {
    await peer(room + '/leave', {})
    await peer(messages, undefined, 403)
    await join()
    expect(await peer(messages)).toEqual([])
  }
  if (cause === 'expiry') server.db.prepare('UPDATE community_devices SET expiresAt=0 WHERE deviceId=?').run(paired.deviceId)
  if (cause === 'revoke' || cause === 'pause') {
    await change(cause)
    await change('resume', 2, 409)
    await request(devicePath + 'claim', {}, cause === 'pause' ? 403 : 401)
  }
  if (cause === 'pause') await change('resume', 3)
  const before = await history()
  const response = { ...lease(job), result: { remaining: 42 } }
  expect(await request(devicePath + 'receipt', response)).toEqual({ late: true })
  expect(await request(devicePath + 'receipt', response)).toEqual({ late: true })
  expect(await history()).toEqual(before)
  expect((await page()).receipts).toMatchObject([{ runId: job.runId, late: true, result: response.result }])
  if (cause === 'pause') expect((await claim())?.lease).not.toBe(job.lease)
  if (cause === 'expiry') await request(devicePath + 'claim', {}, 401)
  expect(server.runs).toHaveLength(0)
})
