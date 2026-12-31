import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  appointmentAdminPath, appointmentPath, prepareAppointment, type AppointmentCommand,
  type AppointmentReceipt, type AppointmentSource, type AppointmentTicket,
} from '../../../packages/contracts/appointment.ts'
import { jsonPost } from '../../../packages/contracts/index.ts'
import { UserError, type AppEnv } from '../../../packages/contracts/server.ts'
import { invokeAppointment } from '../../../packages/light-apps/projects/appointment.ts'
import type { ProjectVersion } from '../../../packages/light-apps/projects/contract.ts'
import { createCommunity } from '../index.ts'
import { appointmentFixture } from './appointment-fixture.ts'

let env: ReturnType<typeof appointmentFixture>
const signal = new AbortController().signal
const button = { kind: 'button' } as const
const assistant = { kind: 'assistant', runId: 'my-run', callId: 'call' } as const
const project = { kind: 'project', projectId: 'trainer', version: 1 } as const

beforeEach(async () => {
  env = appointmentFixture()
  await env.open()
  env.changes.length = 0
})
afterEach(() => {
  env.db.close()
  vi.useRealTimers()
})

async function prepare(id: string, source: AppointmentSource = button, command?: AppointmentCommand) {
  const scope = { source, command: command ?? (await env.page(id)).actions[0] }
  const { requestId } = await env.api(id)<AppointmentTicket>(appointmentPath + '/prepare', jsonPost(scope))
  return { ...scope, requestId, confirmed: true }
}
const submit = (id: string, input: unknown) => env.api(id)<AppointmentReceipt>(appointmentPath, jsonPost(input))

test('ordinary coaches approve only their assigned requests, including simultaneous retries across clients', async () => {
  expect(env.getUser('xia').role).toBe('user')
  await expect(env.api('xia')(appointmentAdminPath)).rejects.toMatchObject({ status: 403 })
  const request = await prepare('an')
  const [pending, retry] = await Promise.all([submit('an', request), submit('an', request)])
  expect(pending).toEqual(retry)
  expect(pending).toMatchObject({ status: 'pending', version: 1, start: env.start })
  expect(env.changes).toEqual(['an', 'xia'])
  expect(await env.page('an')).toMatchObject({ actions: [], records: [{ role: 'member', counterpart: '小夏' }] })
  expect(await env.page('lin')).toMatchObject({ actions: [], records: [] })
  const approval = await prepare('xia', assistant)
  expect(approval.command).toMatchObject({ action: 'approve', appointmentId: pending.id, expectedVersion: 1 })
  for (const actorId of ['an', 'lin', 'wu']) {
    await expect(prepare(actorId, button, { ...approval.command, actorId })).rejects.toMatchObject({ status: 403 })
  }
  const other = await prepare('xia', project)
  const approved = await submit('xia', approval)
  expect(approved).toEqual({ ...pending, version: 2, status: 'approved' })
  expect(await submit('xia', approval)).toEqual(approved)
  await expect(submit('xia', other)).rejects.toMatchObject({ status: 409 })
  expect(env.changes).toEqual(['an', 'xia', 'an', 'xia'])
  expect((await env.page('an')).records[0]).toMatchObject(approved)
  expect((await env.page('xia')).records[0]).toMatchObject({ ...approved, role: 'coach', counterpart: '安然' })
  expect(JSON.stringify(await env.page('xia'))).not.toMatch(/@example|grantId|sessionId|callId/)
})

test('binds exact confirmed action, source, session, expiry, membership and record versions before writing', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const input = await prepare('an', project)
  const { command } = input
  await expect(submit('an', { ...input, confirmed: false })).rejects.toMatchObject({ status: 400 })
  await expect(submit('an', { ...input, source: button })).rejects.toMatchObject({ status: 403 })
  await expect(submit('an', { ...input, source: { ...project, version: 2 } })).rejects.toMatchObject({ status: 403 })
  await expect(submit('an', { ...input, command: { ...command, start: env.start + 60_000 } })).rejects.toMatchObject({ status: 403 })
  await expect(prepare('an', button, { ...command, expectedVersion: 1 })).rejects.toMatchObject({ status: 409 })
  env.db.exec("INSERT INTO auth_session SELECT 'another',userId,expiresAt FROM auth_session WHERE id='an'")
  await expect(env.api('an', 'another')(appointmentPath, jsonPost(input))).rejects.toMatchObject({ status: 403 })
  vi.setSystemTime(Date.now() + 120_001)
  await expect(submit('an', input)).rejects.toMatchObject({ status: 403 })
  const pending = await prepare('an')
  await env.request('lin', '/admin/members/an', { groupName: 'B', advisorId: 'wu', version: 0 })
  await expect(submit('an', pending)).rejects.toMatchObject({ status: 409 })
  const current = await prepare('an')
  env.db.exec("DELETE FROM auth_session WHERE userId='an'")
  await expect(submit('an', current)).rejects.toMatchObject({ status: 401 })
  expect((await env.page('xia')).records).toEqual([])
})

test('revocation and reassignment fence old pages, existing receipts and pending approvals', async () => {
  const request = await prepare('an')
  await submit('an', request)
  const approval = await prepare('xia', assistant)
  await env.admin({ action: 'assign', memberId: 'an', coachId: null, version: 1 })
  expect(await env.page('xia')).toMatchObject({ start: null, records: [], actions: [] })
  await expect(submit('xia', approval)).rejects.toMatchObject({ status: 403 })
  await expect(env.admin({ action: 'assign', memberId: 'an', coachId: 'wu', version: 1 })).rejects.toMatchObject({ status: 409 })
  await env.admin({ action: 'assign', memberId: 'an', coachId: 'xia', version: 2 })
  await expect(submit('an', request)).rejects.toMatchObject({ status: 403 })
  await expect(submit('xia', approval)).rejects.toMatchObject({ status: 403 })
  expect((await env.page('an')).records[0].status).toBe('revoked')
  await submit('an', await prepare('an'))
  expect((await env.page('xia')).records).toHaveLength(1)
})

test('a restored instance resumes the publication, grants and receipt without sending another notification', async () => {
  await submit('an', await prepare('an'))
  const approval = await prepare('xia', assistant)
  const receipt = await submit('xia', approval)
  env.module.close()
  using dir = mkdtempDisposableSync(join(tmpdir(), 'appointment-'))
  const file = join(dir.path, 'snapshot.db')
  await backup(env.db, file)
  using db = new DatabaseSync(file)
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('user', env.getUser('xia'))
    c.set('authSession', { id: 'xia', expiresAt: new Date(Date.now() + 3600_000) })
    await next()
  })
  const notify = vi.fn()
  const restored = createCommunity(app, { ...env.services, db, notify })
  expect(await (await app.request(appointmentPath, jsonPost(approval))).json()).toEqual(receipt)
  expect(await (await app.request(appointmentPath)).json()).toMatchObject({
    contentVersion: 1, enabled: true, start: env.start, actions: [], records: [receipt],
  })
  expect(notify).not.toHaveBeenCalled()
  restored.close()
})

test('updates preserve old bookings and disablement denies old approvals as well as new tool calls', async () => {
  const request = await prepare('an')
  await submit('an', request)
  const old = await prepare('xia', assistant)
  await env.admin({ action: 'disable', contentVersion: 1 })
  await expect(submit('an', request)).rejects.toMatchObject({ status: 403 })
  await expect(submit('xia', old)).rejects.toMatchObject({ status: 403 })
  await expect(prepare('xia', assistant, old.command)).rejects.toMatchObject({ status: 403 })
  expect(await env.page('xia')).toMatchObject({ enabled: false, actions: [], records: [] })
  await env.admin({ action: 'publish', start: env.start + 3_600_000, contentVersion: 2 })
  await expect(submit('xia', old)).rejects.toMatchObject({ status: 409 })
  const fresh = await prepare('xia', assistant)
  expect(fresh.command).toMatchObject({ start: env.start, contentVersion: 3 })
  await submit('xia', fresh)
  expect(await env.page('an')).toMatchObject({ contentVersion: 3, records: [{ contentVersion: 1, status: 'approved' }] })
  env.module.close()
  await expect(submit('xia', fresh)).rejects.toMatchObject({ status: 404 })
})

test('only one member gets the same slot and another member cannot see their details', async () => {
  for (const memberId of ['an', 'xia']) {
    await env.admin({ action: 'assign', memberId, coachId: 'wu', version: memberId === 'an' ? 1 : 0 })
    await submit(memberId, await prepare(memberId))
  }
  const commands = (await env.page('wu')).actions
  const pending = await Promise.all(commands.map(item => prepare('wu', button, item)))
  const results = await Promise.allSettled(pending.map(input => submit('wu', input)))
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect((await env.page('wu')).records.map(item => item.status).sort()).toEqual(['approved', 'full'])
  expect(JSON.stringify(await env.page('an'))).not.toContain('小夏')
  expect(JSON.stringify(await env.page('xia'))).not.toContain('安然')
})

test('a failed notification rolls back changes and the original request can be retried', async () => {
  const commit = await prepareAppointment(env.api('an'), button, (await env.page('an')).actions[0], signal)
  const notify = vi.spyOn(env.services, 'notify').mockImplementationOnce(() => { throw new UserError('outbox failed', 503) })
  await expect(commit()).rejects.toThrow('outbox failed')
  expect((await env.page('an')).records).toEqual([])
  notify.mockRestore()
  expect(await commit()).toMatchObject({ version: 1, status: 'pending' })
})

test('isolated projects must review the host-selected operation, still be installed and receive only the approved projection', async () => {
  const host = { scope: 'local', server: 'https://example.test', userId: 'an', api: env.api('an'), communityAppointments: true }
  const version: ProjectVersion = { number: 1, createdAt: 1, lock: {}, project: {
    title: 'Studio', entry: 'index.html', kind: 'web', format: 1, files: {}, dependencies: {}, functions: {}, tests: [],
  } }
  const valid = vi.fn(async () => {})
  const review = vi.fn(async () => {})
  const run = (input: unknown) => invokeAppointment(host, 'trainer', version, input, review, valid, signal)
  await expect(run({ action: 'apply', actorId: 'xia' })).rejects.toThrow()
  await expect(run({ action: 'apply', contentVersion: 0 })).rejects.toThrow()
  expect(review).not.toHaveBeenCalled()
  review.mockRejectedValueOnce(new Error('cancelled'))
  await expect(run({ action: 'apply' })).rejects.toThrow('cancelled')
  review.mockImplementationOnce(async () => { valid.mockRejectedValueOnce(new Error('removed')) })
  await expect(run({ action: 'apply' })).rejects.toThrow('removed')
  expect(env.changes).toEqual([])
  expect(await run({ action: 'apply' })).toEqual({ start: env.start, status: 'pending' })
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('Studio'),
    content: expect.stringContaining('小夏') }), signal)
})
