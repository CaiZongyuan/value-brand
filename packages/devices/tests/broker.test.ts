import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DeviceInfo, DeviceJob, DeviceStepResult } from '../../contracts/device.ts'
import type { Conversation, Message } from '../../contracts/index.ts'
import { UserError } from '../../contracts/server.ts'
import { host } from './host.ts'

type Server = Awaited<ReturnType<typeof host>>
type Login = Awaited<ReturnType<Server['login']>>
const registration = { name: 'Desktop', platform: 'desktop', tools: ['device_time'] }
const question = { text: '现在几点？', clientMessageId: 'one' }
const generate = { kind: 'generate', round: 0 }
const finish = { kind: 'finish' }
let server: Server
let database: string | undefined

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
})
afterEach(() => {
  if (server?.db.isOpen) server.close()
  if (database) unlinkSync(database)
  database = undefined
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

function client(login: Login) {
  return async function request<T>(path: string, data?: unknown, status = 200): Promise<T> {
    const res = await server.app.request('/api/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { ...login.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
    expect(res.status, path).toBe(status)
    return await res.json() as T
  }
}

async function setup(onDisk = false) {
  if (onDisk) database = join(import.meta.dirname, randomUUID() + '.sqlite')
  server = await host(database)
  const login = await server.login()
  const request = client(login)
  const device = await request<DeviceInfo>('devices/register', registration)
  const deviceId = device.id
  const execution = { deviceId, allowHandoff: false }
  const input = { ...question, execution }
  const room = server.chat.main(login.user)
  const messages = 'conversations/' + room + '/messages'
  async function claim() {
    return (await request<{ job: DeviceJob | null }>('devices/' + deviceId + '/claim', {})).job
  }
  async function start(allowHandoff = false) {
    await request(messages, { ...input, execution: { deviceId, allowHandoff } })
    const job = (await claim())!
    const url = 'device-runs/' + job.runId + '/'
    const auth = { deviceId, lease: job.lease }
    const step = (step: unknown, status?: number) => request<DeviceStepResult>(url + 'step', { ...auth, step }, status)
    return { job, url, auth, step }
  }
  return { login, request, device, deviceId, execution, input, room, messages, claim, start }
}

async function restart() {
  server.close()
  server = await host(database)
}

function holdStep() {
  let finishStep: (result: DeviceStepResult) => void
  let entered: () => void
  const result = new Promise<DeviceStepResult>(resolve => { finishStep = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const call = vi.spyOn(server.session, 'step').mockImplementation(() => {
    entered()
    return result
  })
  return { call, started, complete: () => finishStep({ kind: 'turn', turn: { text: '迟到', calls: [] } }) }
}

it('keeps automatic client registration private until the owner enables delegation', async () => {
  const { request, deviceId, messages, input, claim } = await setup()
  const other = client(await server.login())
  await request('devices/register', { ...registration, localOnly: true })
  expect(await other('devices')).toEqual([])
  await other(messages, input, 403)
  await request(messages, input)
  expect(await claim()).toMatchObject({ deviceId })
  await request('devices/register', registration)
  expect(await other('devices')).toMatchObject([{ id: deviceId }])
})

it('withdraws queued remote requests when switching to local only while keeping local work', async () => {
  const { request, start, messages, input, claim } = await setup()
  const phone = client(await server.login())
  const { job, step } = await start()
  const topic = await phone<Conversation>('conversations', { kind: 'topic' })
  const remote = 'conversations/' + topic.id + '/messages'
  await phone(remote, input)
  await request('devices/register', { ...registration, localOnly: true })
  expect(await claim()).toEqual(job)
  await step(finish)
  expect(await claim()).toBeNull()
  expect((await request<Message[]>(remote)).at(-1)?.status).toBe('failed')
  expect((await request<Message[]>(messages)).at(-1)?.status).toBe('sent')
})

it('fences remote leases and retries across re-enabling and restart, with a fresh grant per retry', async () => {
  const { request, start, messages, input, claim, deviceId } = await setup(true)
  const phone = client(await server.login())
  const { job, step } = await start()
  await step(finish)
  const retry = 'runs/' + job.runId + '/retry'
  const remote = await phone<Message>(retry, { clientRequestId: 'remote' })
  const claimed = (await claim())!
  expect(claimed.runId).toBe(remote.runId)
  const auth = { deviceId, lease: claimed.lease }
  const url = 'device-runs/' + claimed.runId + '/'
  await request(url + 'ping', auth)
  const topic = await phone<Conversation>('conversations', { kind: 'topic' })
  const queued = 'conversations/' + topic.id + '/messages'
  await phone(queued, input)
  await request('devices/register', { ...registration, localOnly: true })
  await request('devices/register', registration)
  await request(url + 'ping', auth, 409)
  await request(url + 'step', { ...auth, step: finish }, 409)
  await restart()
  expect(await claim()).toBeNull()
  expect((await request<Message[]>(queued)).at(-1)?.status).toBe('failed')
  expect((await request<Message[]>(messages)).at(-1)?.status).toBe('failed')
  await request('devices/register', { ...registration, localOnly: true })
  await phone(retry, { clientRequestId: 'denied' }, 403)
  const local = await request<Message>(retry, { clientRequestId: 'local' })
  await restart()
  expect(await claim()).toMatchObject({ deviceId, runId: local.runId })
})

it('binds registration and every RPC to one login, while another login can send to the same device', async () => {
  const { request, device, deviceId, messages, input, claim, login } = await setup()
  const phone = client(await server.login())
  const stranger = client(await server.login('user2@example.test'))
  await request('devices/register', { ...registration, tools: ['shell'] }, 400)
  await request('devices/register', { ...registration, id: deviceId }, 400)
  expect(await request('devices/register', { ...registration, name: ' Laptop ' }))
    .toMatchObject({ id: deviceId, name: 'Laptop', online: true })
  expect(await phone('devices')).toEqual([{ ...device, name: 'Laptop', lastSeen: expect.any(Number) }])
  expect(await stranger('devices')).toEqual([])
  const other = await phone<DeviceInfo>('devices/register', registration)
  expect(other.id).not.toBe(deviceId)
  const source = await phone<Message>(messages, input)
  expect(await phone(messages, input)).toEqual(source)
  await phone(messages, { ...input, execution: { deviceId, allowHandoff: true } }, 409)
  expect(server.runs).toHaveLength(1)
  expect(server.runs[0]).toMatchObject({ source, execution: input.execution })
  expect(server.broker.capabilities(server.runs[0])).toEqual(['device_time'])
  expect(server.db.prepare("SELECT user_id,key FROM auth_changes WHERE kind='device'").all())
    .toEqual([{ user_id: login.user.id, key: deviceId }])
  const job = (await claim())!
  expect(await claim()).toEqual(job)
  expect(job).toEqual({ runId: server.runs[0].id, roomId: source.conversationId, deviceId, allowHandoff: false,
    lease: expect.any(String), prompt: input.text, tools: server.session.tools })
  const auth = { deviceId, lease: job.lease }
  const url = 'device-runs/' + job.runId + '/'
  for (const denied of [stranger, phone]) {
    await denied('devices/' + deviceId + '/claim', {}, 403)
    await denied('devices/' + deviceId + '/offline', {}, 403)
    await denied(url + 'ping', auth, 403)
    await denied(url + 'step', { ...auth, step: generate }, 403)
    await denied(url + 'release', { ...auth, reason: 'failed' }, 403)
  }
  await phone(url + 'step', { ...auth, deviceId: other.id, step: generate }, 409)
  await request(url + 'ping', { ...auth, lease: 'wrong' }, 409)
  await request(url + 'step', { ...auth, step: { ...finish, answer: 'forged' } }, 400)
  const step = vi.spyOn(server.session, 'step')
  const answer = vi.spyOn(server.session, 'answer')
  await request(url + 'step', { ...auth, step: generate })
  const tool = { kind: 'tool', callId: 'one', local: { text: 'confirmed' } }
  await request(url + 'step', { ...auth, step: tool })
  await request(url + 'step', { ...auth, step: finish })
  await request(url + 'step', { ...auth, step: finish })
  expect(step.mock.calls).toEqual([[generate], [tool], [finish]])
  expect(answer).toHaveBeenCalledTimes(1)
  await request(url + 'step', { ...auth, step: generate }, 409)
  const history = await phone<Message[]>(messages)
  expect(history).toEqual([source, expect.objectContaining({ execution: input.execution, runId: job.runId, status: 'sent', text: 'model' })])
  const retry = 'runs/' + job.runId + '/retry'
  const reply = await phone<Message>(retry, { clientRequestId: 'redo' })
  expect(reply.execution).toEqual(input.execution)
  expect(await phone(retry, { clientRequestId: 'redo' })).toEqual(reply)
  expect((await claim())?.runId).toBe(reply.runId)
  expect(server.runs[1].execution).toEqual(input.execution)
})

it('rejects other accounts, direct, group and ops targets and rolls back a failed send including its target', async () => {
  const { request, deviceId, input, login, messages } = await setup()
  const admin = client(await server.login('admin@example.test'))
  const mine = await admin<DeviceInfo>('devices/register', registration)
  const adminMain = await admin<Conversation>('conversations', { kind: 'main' })
  await admin('conversations/' + adminMain.id + '/messages', input, 403)
  for (const kind of ['group', 'direct', 'ops']) {
    const room = await admin<Conversation>('conversations', { kind, ...(kind === 'direct' && { peerId: login.user.id }) })
    await admin('conversations/' + room.id + '/messages', { ...question, execution: { deviceId: mine.id, allowHandoff: false } }, 403)
  }
  await request(messages, { ...input, execution: { deviceId } }, 400)
  await request(messages, { ...input, execution: { deviceId, allowHandoff: 'false' } }, 400)
  server.db.exec(`CREATE TRIGGER fail_reply BEFORE INSERT ON chat_messages WHEN NEW.runId IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'failed reply'); END`)
  expect(() => server.chat.send(login.user, server.chat.main(login.user), input)).toThrow('failed reply')
  expect(server.db.prepare('SELECT * FROM chat_execution').all()).toEqual([])
  expect(server.db.prepare('SELECT * FROM device_dispatch').all()).toEqual([])
  expect(await request(messages)).toEqual([])
  expect(server.runs).toHaveLength(0)
})

it('shares an in-flight step, rejects competing writes and fences a late response after stop', async () => {
  const { request, start, claim, messages } = await setup()
  const { job, url, auth, step } = await start(true)
  const held = holdStep()
  const first = step(generate, 409)
  await held.started
  const second = step(generate, 409)
  await step(finish, 409)
  await request('runs/' + job.runId + '/stop', {})
  held.complete()
  await Promise.all([first, second])
  expect(held.call).toHaveBeenCalledTimes(1)
  expect(await claim()).toBeNull()
  await request(url + 'ping', auth, 409)
  await request(url + 'release', { ...auth, reason: 'background' }, 409)
  await step(finish, 409)
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'stopped', text: '' })
})

it('hands off once after the in-flight operation settles and rejects the old lease immediately', async () => {
  const { request, start, claim, messages } = await setup()
  const { url, auth, step } = await start(true)
  const handoff = vi.spyOn(server.session, 'handoff')
  const held = holdStep()
  const response = step(generate, 409)
  await held.started
  const release = { ...auth, reason: 'background' }
  await request(url + 'release', release)
  await request(url + 'release', release)
  await request(url + 'ping', auth, 409)
  expect(await claim()).toBeNull()
  expect(handoff).not.toHaveBeenCalled()
  held.complete()
  await response
  expect(handoff).toHaveBeenCalledTimes(1)
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'sent', text: 'handoff' })
})

it('renews with ping, rotates expired and released leases and fails unclaimed work in bounded time', async () => {
  const { request, start, claim, messages, input, deviceId } = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const { url, auth, job, step } = await start()
  const handoff = vi.spyOn(server.session, 'handoff')
  vi.advanceTimersByTime(12_000)
  await request(url + 'ping', auth)
  vi.advanceTimersByTime(12_000)
  expect(await claim()).toEqual(job)
  vi.advanceTimersByTime(8_000)
  await step(generate, 409)
  const renewed = (await claim())!
  expect(renewed.lease).not.toBe(job.lease)
  await request(url + 'release', { deviceId, lease: renewed.lease, reason: 'background' })
  expect(await request('devices')).toMatchObject([{ online: false }])
  await request(messages, input)
  await request(messages, { ...input, clientMessageId: 'two' }, 409)
  expect((await claim())!.lease).not.toBe(renewed.lease)
  await request('devices/' + deviceId + '/offline', {})
  vi.advanceTimersByTime(25_000)
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'failed', text: expect.stringContaining('等待设备超时') })
  expect(handoff).not.toHaveBeenCalled()
  expect(await claim()).toBeNull()
  vi.advanceTimersByTime(36_000)
  expect(await request('devices')).toMatchObject([{ online: false }])
})

it('propagates an unresolved local tool failure during automatic takeover and rejects a late finish', async () => {
  const { request, start, messages } = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const { step } = await start(true)
  const handoff = vi.spyOn(server.session, 'handoff').mockRejectedValue(new UserError('请回原设备确认', 409))
  vi.advanceTimersByTime(20_000)
  await step(finish, 409)
  expect(handoff).toHaveBeenCalledTimes(1)
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'failed', text: '请回原设备确认' })
})

it('revokes the lease on logout even while a step is pending, without allowing a new login to recover it', async () => {
  const { request, start, messages, deviceId } = await setup()
  const { step } = await start(true)
  const handoff = vi.spyOn(server.session, 'handoff')
  const held = holdStep()
  const result = step(generate, 409)
  await held.started
  await request('logout', {})
  held.complete()
  await result
  await step(finish, 401)
  const again = client(await server.login())
  expect(await again('devices')).toEqual([])
  expect((await again<DeviceInfo>('devices/register', registration)).id).not.toBe(deviceId)
  await again('devices/' + deviceId + '/claim', {}, 403)
  expect((await again<Message[]>(messages)).at(-1)?.status).toBe('failed')
  expect(handoff).not.toHaveBeenCalled()
})

it('invalidates changed capabilities and stops using old grants on an expired login', async () => {
  const { request, start, messages, deviceId } = await setup()
  const { step } = await start()
  await request('devices/register', { ...registration, tools: [] })
  await step(generate, 409)
  expect((await request<Message[]>(messages)).at(-1)?.status).toBe('failed')
  const phone = client(await server.login())
  server.db.prepare('UPDATE auth_session SET expiresAt=? WHERE id=(SELECT sessionId FROM device_registrations WHERE id=?)')
    .run(new Date(0).toISOString(), deviceId)
  expect(await phone('devices')).toEqual([])
  await request('devices/' + deviceId + '/claim', {}, 401)
})

it('requires re-enabling after disable, even with delayed idle claims or a repeated release', async () => {
  const { request, deviceId, start, messages } = await setup()
  const { auth, url } = await start(true)
  const release = { ...auth, reason: 'disabled' }
  const handoff = vi.spyOn(server.session, 'handoff')
  await request(url + 'release', release)
  await request(url + 'release', { ...release, reason: 'background' }, 409)
  await request('devices/' + deviceId + '/offline', {})
  await request('devices/' + deviceId + '/claim', {}, 403)
  expect((await request<Message[]>(messages)).at(-1)?.status).toBe('failed')
  expect(handoff).not.toHaveBeenCalled()
  expect(await request('devices/register', registration)).toMatchObject({ id: deviceId, online: true })
  await request(url + 'release', release)
  expect(await request('devices')).toMatchObject([{ online: true }])
})

it('keeps protocol errors retryable, propagates quota refusal and releases the slot', async () => {
  const { start, claim, messages, request } = await setup()
  const { step } = await start()
  vi.spyOn(server.session, 'step')
    .mockImplementationOnce(() => { throw new UserError('轮次错误', 409) })
    .mockRejectedValueOnce(new UserError('额度不足', 429))
  await step({ kind: 'generate', round: 1 }, 409)
  expect(await step(generate, 429)).toEqual({ error: '额度不足' })
  expect(await claim()).toBeNull()
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'failed', text: '额度不足' })
})

it('caps a stalled run even when the device keeps renewing', async () => {
  const { request, start, messages } = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const { url, auth } = await start()
  for (let i = 1; i < 12; i++) {
    vi.advanceTimersByTime(15_000)
    await request(url + 'ping', auth)
  }
  vi.advanceTimersByTime(15_000)
  await request(url + 'ping', auth, 409)
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'failed', text: expect.stringContaining('超时') })
})

it('serializes topics on one device and leaves capacity for server replies', async () => {
  const { request, input, start, claim } = await setup()
  const { url, auth } = await start(true)
  const topic = await request<Conversation>('conversations', { kind: 'topic' })
  const another = await request<Conversation>('conversations', { kind: 'topic' })
  const path = 'conversations/' + another.id + '/messages'
  await request('conversations/' + topic.id + '/messages', input)
  await request(path, question)
  expect(server.runs.map(r => r.execution)).toEqual([{ ...input.execution, allowHandoff: true }, undefined])
  const history = await request<Message[]>(path)
  expect(history[1].text).toBe('server')
  expect(history.every(message => !('execution' in message))).toBe(true)
  await request(url + 'release', { ...auth, reason: 'failed' })
  expect((await claim())?.roomId).toBe(topic.id)
})

it('reopens SQLite with the same device, run and reply, fences the old lease and delivers once', async () => {
  const { start, claim, request, messages, input } = await setup(true)
  const { job, step } = await start()
  const before = await request<Message[]>(messages)
  await restart()
  expect(server.runs[0]).toMatchObject({ id: job.runId, execution: input.execution })
  expect(await request(messages, input)).toEqual(before[0])
  await step(finish, 409)
  const current = (await claim())!
  expect(current.lease).not.toBe(job.lease)
  expect(current.runId).toBe(job.runId)
  const payload = { deviceId: current.deviceId, lease: current.lease, step: finish }
  await request('device-runs/' + current.runId + '/step', payload)
  await restart()
  await request('device-runs/' + current.runId + '/step', payload)
  expect(server.runs).toEqual([])
  expect(await request(messages)).toEqual([before[0], { ...before[1], version: 2, text: 'model', status: 'sent' }])
})

it('resumes the server side of an accepted handoff after restart even if the device reconnected', async () => {
  const { start, claim, request, messages } = await setup(true)
  const { step, url, auth, job } = await start(true)
  const held = holdStep()
  const old = step(generate, 409)
  await held.started
  await request(url + 'release', { ...auth, reason: 'background' })
  expect(await claim()).toBeNull()
  await restart()
  held.complete()
  await old
  expect(await claim()).toBeNull()
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ runId: job.runId, status: 'sent', text: 'handoff' })
})

it('upgrades old dispatches without replaying unproven work and keeps finished receipts', async () => {
  const { request, start, messages, claim, input, deviceId } = await setup(true)
  const { step } = await start()
  await step(finish)
  await request(messages, { ...input, clientMessageId: 'next' })
  const pending = (await claim())!
  await request(messages, { ...input, clientMessageId: 'queued' })
  const body = { deviceId, lease: pending.lease, reason: 'background' }
  await request('device-runs/' + pending.runId + '/release', body)
  await request('devices/register', registration)
  // Old versions only wrote a dispatch row after a release, handoff or finish.
  server.db.exec(`DELETE FROM device_dispatch WHERE receipt IS NULL;
    DROP TRIGGER device_restrict; ALTER TABLE device_dispatch DROP COLUMN origin`)
  await restart()
  await step(finish)
  expect(await claim()).toBeNull()
  const history = await request<Message[]>(messages)
  expect(history[1]).toMatchObject({ status: 'sent', text: 'model', version: 2 })
  for (const reply of [history[3], history[5]]) {
    expect(reply).toMatchObject({ status: 'failed', text: expect.stringContaining('重新生成') })
  }
  await request('devices/register', { ...registration, localOnly: true })
  const retry = await request<Message>('runs/' + pending.runId + '/retry', { clientRequestId: 'upgrade' })
  expect(await claim()).toMatchObject({ runId: retry.runId, deviceId })
})

it('upgrades a database without device tables and replays legacy sends without a target', async () => {
  const { request, messages } = await setup(true)
  const source = await request(messages, question)
  const before = await request<Message[]>(messages)
  server.db.exec('DROP TABLE chat_execution; DROP TABLE device_dispatch; DROP TABLE device_registrations')
  await restart()
  expect(await request(messages, question)).toEqual(source)
  expect(await request(messages)).toEqual(before)
  expect(server.runs).toEqual([])
  expect(await request('devices')).toEqual([])
  const retry = await request<Message>('runs/' + before[1].runId + '/retry', {})
  expect(retry).not.toHaveProperty('execution')
  expect((await request<Message[]>(messages)).at(-1)).toMatchObject({ status: 'sent', text: 'server' })
})
