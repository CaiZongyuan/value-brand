import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { jsonPost } from '../contracts/index.ts'
import { alice, host } from '../personal/tests/host.ts'
import { localAt } from '../personal/time.ts'
import type { Dashboard } from '../personal/types.ts'
import { createAccounts } from './accounts.ts'
import { meter, pendingCharge } from './meter.ts'
import { pendingCalls, reviewCall } from './settlement.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

test.each(['charged', 'not-charged'] as const)('waits through restart, applies %s once and retries only delivery', async outcome => {
  vi.useFakeTimers()
  const now = Date.parse('2026-11-04T04:00:00Z')
  vi.setSystemTime(now)
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_ID', 'fast')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', cost: { input: 1, output: 2 } }]))
  const first = host()
  using db = first.db
  const accounts = createAccounts(first.services)
  const subject = { kind: 'user' as const, id: alice.id }
  const zone = 'Asia/Shanghai'
  const plan = { text: 'private-report', mode: 'report', zone, repeat: 'once', start: localAt(now, zone) }
  const response = await first.app.request('/api/personal', jsonPost({ action: 'plan', requestId: randomUUID(), plan }))
  expect(response.status).toBe(200)
  const send = vi.fn()
  first.services.respond = async run => {
    const usage = meter(db, accounts, run.id, subject)
    usage.reserve('fast', 'round', 12, 20, 1)
    send(run.id)
    throw pendingCharge()
  }
  first.personal.start()
  await vi.advanceTimersByTimeAsync(1500)
  first.personal.close()
  first.services.chat.close()
  expect(send).toHaveBeenCalledOnce()
  const next = host(db)
  const resumed = createAccounts(next.services)
  const state = async (): Promise<Dashboard> => (await next.app.request('/api/personal')).json()
  const post = vi.fn(next.services.chat.post)
  post.mockImplementationOnce(() => { throw new Error('offline') })
  next.services.chat.post = post
  next.services.respond = async run => {
    const usage = meter(db, resumed, run.id, subject)
    const call = usage.reserve('fast', 'round', 12, 20, 1)
    send(run.id)
    usage.settle(call.id, { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0 }, 200, true)
    return 'delivered'
  }
  next.personal.start()
  try {
    await vi.advanceTimersByTimeAsync(180_000)
    expect(send).toHaveBeenCalledOnce()
    const [pending] = pendingCalls(db)
    expect(pending).toMatchObject({ reserved: 32, reservedMicros: 52 })
    expect((await state()).runs[0]).toMatchObject({ status: 'queued', error: expect.stringContaining('费用待核对') })
    const receipt = { attemptId: pending.attemptId, receiptId: 'upstream', outcome,
      ...(outcome === 'charged' ? { input: 10, output: 5 } : {}) }
    reviewCall(db, 'admin', receipt)
    reviewCall(db, 'admin', receipt)
    await vi.advanceTimersByTimeAsync(20_000)
    const [run] = (await state()).runs
    if (outcome === 'charged') {
      expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('已计费') })
      expect(send).toHaveBeenCalledOnce()
      expect(post).not.toHaveBeenCalled()
    } else {
      expect(run).toMatchObject({ status: 'succeeded', delivery: 'delivered', sends: 2 })
      expect(send.mock.calls).toEqual([[run.id], [run.id]])
      expect(next.messages.size).toBe(1)
      expect(post.mock.calls[1][3]).toEqual(post.mock.calls[0][3])
    }
    expect(resumed.dailyTotals(alice.id)).toMatchObject({ reservedTokens: 0, reservedMicros: 0, usedTokens: 15, usedMicros: 20 })
  } finally {
    next.personal.close()
    next.services.chat.close()
  }
})
