import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApplication } from '../../../apps/server/application.ts'
import {
  appointmentAdminPath, appointmentPath, appointmentToolName, prepareAppointment, type AppointmentPage,
} from '../../../packages/contracts/appointment.ts'
import type { DeviceJob, DeviceTurn } from '../../../packages/contracts/device.ts'
import { jsonPost, type Api } from '../../../packages/contracts/index.ts'
import { login } from '../../../tests/compat/fixture.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function setup() {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  vi.stubEnv('MODULES', 'community')
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_ID', 'appointment-test')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_API_KEY', '')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'appointment-assistant-'))
  onTestFinished(() => dir.remove())
  const { app, close } = await createApplication(dir.path, false)
  onTestFinished(close)

  async function client(email: string) {
    const { user, authorization } = await login(app, email)
    const api: Api = async (path, init) => {
      const response = await app.request(path, { ...init, headers: { ...init?.headers, authorization } })
      const data = await response.json()
      if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status })
      return data
    }
    return { user, api, page: () => api<AppointmentPage>(appointmentPath) }
  }
  const admin = await client('admin@example.test')
  const member = await client('user1@example.test')
  const coach = await client('user2@example.test')
  const phone = await client(coach.user.email)
  const start = Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000
  await admin.api(appointmentAdminPath, jsonPost({ action: 'publish', contentVersion: 0, start }))
  await admin.api(appointmentAdminPath, jsonPost({ action: 'assign', memberId: member.user.id, coachId: coach.user.id, version: 0 }))
  const signal = new AbortController().signal
  const apply = await prepareAppointment(member.api, { kind: 'button' }, (await member.page()).actions[0], signal)
  const pending = await apply()
  const command = (await coach.page()).actions[0]
  const { id: deviceId } = await coach.api<{ id: string }>('/api/devices/register', jsonPost({
    name: 'Desktop', platform: 'desktop', tools: [appointmentToolName, 'device_time'],
  }))
  const room = await phone.api<{ id: string }>('/api/conversations', jsonPost({ kind: 'main' }))
  await phone.api('/api/conversations/' + room.id + '/messages', jsonPost({
    text: '批准教练预约', clientMessageId: 'approval', execution: { deviceId, allowHandoff: false },
  }))
  const { job } = await coach.api<{ job: DeviceJob }>('/api/devices/' + deviceId + '/claim', jsonPost({}))
  const credentials = { deviceId, lease: job.lease }
  const route = '/api/device-runs/' + job.runId
  const tool_calls = [
    { id: 'approve', name: appointmentToolName, args: { action: 'approve', appointmentId: pending.id } },
    { id: 'other', name: appointmentToolName, args: { action: 'approve', appointmentId: crypto.randomUUID() } },
    { id: 'stale', name: appointmentToolName, args: { action: 'approve', contentVersion: 0 } },
    { id: 'apply', name: appointmentToolName, args: { action: 'apply' } },
    { id: 'time', name: 'device_time', args: {} },
  ].map(({ id, name, args }, index) => ({ index, type: 'function', id, function: { name, arguments: JSON.stringify(args) } }))
  const chunk = { id: 'completion', choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })))
  const { turn } = await coach.api<{ turn: DeviceTurn }>(route + '/step', jsonPost({ ...credentials, step: { kind: 'generate', round: 0 } }))
  expect(turn.calls[0]).toMatchObject({ name: appointmentToolName, args: { action: 'approve', appointmentId: pending.id } })
  const source = { kind: 'assistant', runId: job.runId, callId: turn.calls[0].id } as const
  const ping = () => coach.api(route + '/ping', jsonPost(credentials))
  const stop = () => phone.api('/api/runs/' + job.runId + '/stop', jsonPost({}))
  return { admin, member, coach, phone, pending, command, source, signal, ping, stop, route, credentials }
}

test('stopping on the phone after a successful ping blocks an in-flight assistant approval', async () => {
  const { member, coach, pending, command, source, signal, ping, stop } = await setup()
  const delayed: Api = async (path, init) => {
    if (path === appointmentPath) expect(await stop()).toMatchObject({ status: 'stopped' })
    return coach.api(path, init)
  }
  const approve = await prepareAppointment(delayed, source, command, signal)
  expect(await ping()).toEqual({ ok: true })
  await expect(approve()).rejects.toMatchObject({ status: 403 })
  await expect(prepareAppointment(coach.api, source, command, signal)).rejects.toMatchObject({ status: 403 })
  expect((await member.page()).records).toMatchObject([pending])
  expect((await coach.page()).actions).toEqual([command])
  const manual = await prepareAppointment(coach.api, { kind: 'button' }, command, signal)
  expect(await manual()).toEqual({ ...pending, status: 'approved', version: 2 })
})

test('only the executing account and session can prepare an action requested by the current appointment call', async () => {
  const { admin, member, coach, phone, source, command, signal } = await setup()
  await expect(prepareAppointment(phone.api, source, command, signal)).rejects.toMatchObject({ status: 403 })
  for (const callId of ['missing', 'time', 'apply', 'other', 'stale']) {
    await expect(prepareAppointment(coach.api, { ...source, callId }, command, signal), callId).rejects.toMatchObject({ status: 403 })
  }
  await admin.api(appointmentAdminPath, jsonPost({ action: 'publish', contentVersion: 1, start: command.start + 3_600_000 }))
  const apply = (await member.page()).actions[0]
  expect(apply.action).toBe('apply')
  await expect(prepareAppointment(member.api, { ...source, callId: 'apply' }, apply, signal)).rejects.toMatchObject({ status: 403 })
})

test('a refused tool call invalidates its pending confirmation while the run is still active', async () => {
  const { member, coach, pending, command, source, signal, route, credentials, ping } = await setup()
  const approve = await prepareAppointment(coach.api, source, command, signal)
  const step = { kind: 'tool', callId: source.callId, local: { error: true, text: '取消预约审批' } }
  await coach.api(route + '/step', jsonPost({ ...credentials, step }))
  expect(await ping()).toEqual({ ok: true })
  await expect(approve()).rejects.toMatchObject({ status: 403 })
  expect((await member.page()).records).toMatchObject([pending])
})

test('a committed approval can replay its receipt after the assistant stops', async () => {
  const { member, coach, pending, command, source, signal, ping, stop } = await setup()
  const approve = await prepareAppointment(coach.api, source, command, signal)
  await ping()
  const receipt = await approve()
  expect(receipt).toEqual({ ...pending, status: 'approved', version: 2 })
  expect(await stop()).toMatchObject({ status: 'stopped' })
  expect(await approve()).toEqual(receipt)
  expect((await member.page()).records).toMatchObject([receipt])
})
