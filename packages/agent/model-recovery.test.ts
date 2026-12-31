import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Message } from '../contracts/index.ts'
import { fixture } from '../messaging/tests/fixture.ts'
import { meter } from '../model-gateway/meter.ts'
import { createAgent } from './index.ts'

function setup() {
  vi.stubEnv('MODEL_GATEWAY', 'mock')
  const dir = mkdtempDisposableSync(join(tmpdir(), 'mock-retry-'))
  const host = fixture()
  host.services.dir = dir.path
  const agent = createAgent(host.services, host.app)
  host.services.respond = agent.respond
  onTestFinished(async () => {
    host.chat.close()
    await agent.close()
    host.db.close()
    dir.remove()
    vi.unstubAllEnvs()
  })
  return { ...host, agent }
}

async function stopAndRetry() {
  const host = setup()
  const { alice, create, messages, request, db } = host
  const { id } = await create({ kind: 'topic', title: 'Stop' })
  const route = 'conversations/' + id + '/messages'
  const draft = { text: 'Long reply '.repeat(12), clientMessageId: 'source' }
  const source = await request<Message>(alice, route, draft)
  expect((await request<Message>(alice, route, draft)).id).toBe(source.id)
  const [, reply] = await messages(id)
  const calls = () => db.prepare('SELECT runId, state, reserved FROM agent_model_calls ORDER BY id').all()
  await expect.poll(() => calls()[0]?.state, { interval: 1 }).toBe('reserved')
  const path = 'runs/' + reply.runId
  const stopped = await request<Message>(alice, path + '/stop', {})
  expect(stopped.status).toBe('stopped')
  expect(calls()[0].state).toBe('reserved')
  const retry = () => request<Message>(alice, path + '/retry', { clientRequestId: 'again' })
  const first = await retry()
  expect((await retry()).id).toBe(first.id)
  return { ...host, id, calls, source, stopped, first }
}

it('regenerates once when a stopped local stream still holds its reservation', async () => {
  const { id, messages, calls, source, stopped, first } = await stopAndRetry()
  await expect.poll(async () => (await messages(id)).at(-1)?.status, { timeout: 3000 }).not.toBe('streaming')
  expect(await messages(id)).toMatchObject([source, stopped, { id: first.id, status: 'sent', replyTo: source.id }])
  expect(calls()).toEqual([
    { runId: stopped.runId, state: 'rejected', reserved: 0 },
    { runId: first.runId, state: 'settled', reserved: 0 },
  ])
})

it.each(['unknown', 'charged'])('blocks a retry if the original call becomes %s during cleanup', async outcome => {
  const { db, request, admin, calls, messages, id } = await stopAndRetry()
  const original = calls()[0]
  const row = db.prepare("UPDATE agent_model_calls SET state='unknown' WHERE state='reserved' RETURNING attemptId").get()!
  if (outcome === 'charged') {
    await request(admin, 'admin/model-receipts', { attemptId: row.attemptId, receiptId: 'bill', outcome, input: 7, output: 2 })
  }
  await expect.poll(async () => (await messages(id))[2].status).toBe('failed')
  expect((await messages(id))[2].text).toContain(outcome === 'charged' ? '已计费' : '费用待核对')
  expect(calls()).toEqual([outcome === 'charged'
    ? { ...original, state: 'settled', reserved: 0 }
    : { ...original, state: 'unknown' }])
})

it('rechecks model access after the stopped stream ends', async () => {
  const { alice, admin, request, messages, id, calls } = await stopAndRetry()
  await request(admin, 'admin/model-accounts/' + alice.id, {
    enabled: false, allowedModels: [], version: 0, operationId: 'revoke', monthlyTokens: null,
  })
  await expect.poll(async () => (await messages(id))[2].status).toBe('failed')
  expect((await messages(id))[2].text).toContain('无权使用')
  expect(calls()).toMatchObject([{ state: 'rejected', reserved: 0 }])
})

it('can stop the waiting retry without sending it or publishing a late reply', async () => {
  const { alice, request, messages, id, first, stopped, calls } = await stopAndRetry()
  const cancelled = await request<Message>(alice, 'runs/' + first.runId + '/stop', {})
  await expect.poll(() => calls()[0]?.state).toBe('rejected')
  expect((await messages(id)).slice(1)).toEqual([stopped, cancelled])
  expect(cancelled.status).toBe('stopped')
  expect(calls()).toHaveLength(1)
})

it('keeps an unmatched mock reservation pending even after the chat run stopped', async () => {
  const { chat, alice, services, agent, db, hold, controls, request, messages } = setup()
  hold()
  const room = chat.main(alice)
  chat.send(alice, room, { text: 'Original', clientMessageId: 'one' })
  const [, reply] = await messages(room)
  const usage = meter(db, agent.accounts, reply.runId!, { kind: 'user', id: alice.id })
  usage.reserve('faux-1', 'untracked', 100, 256, 1)
  const path = 'runs/' + reply.runId
  await request(alice, path + '/stop', {})
  services.respond = agent.respond
  await request(alice, path + '/retry', { clientRequestId: 'again' })
  controls[0].finish('Late reply')
  await expect.poll(async () => (await messages(room))[2].status).toBe('failed')
  expect((await messages(room))[2].text).toContain('费用待核对')
  expect(db.prepare('SELECT state,reserved FROM agent_model_calls').all()).toEqual([{ state: 'reserved', reserved: 356 }])
})
