import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { jsonPost } from '../../contracts/index.ts'
import type { Run } from '../../contracts/server.ts'
import { instant, localAt, nextAfter } from '../time.ts'
import type { Dashboard, PlanInput, Ref } from '../types.ts'
import { alice, host } from './host.ts'

let h: ReturnType<typeof host>
const now = Date.parse('2026-11-04T14:00:00Z')
const clock = (offset: number) => localAt(now + offset, 'Asia/Shanghai')
const plan: PlanInput = { text: '给顾问回电话 📞', start: clock(0), zone: 'Asia/Shanghai', repeat: 'once', mode: 'reminder' }
const event = { title: '去看展', start: new Date(now + 3600000).toISOString(), end: new Date(now + 7200000).toISOString() }
const restart = () => {
  h.personal.close()
  h = host(h.db)
}
const target = ({ id, version }: Ref) => ({ id, version })
const get = async (user = 'alice'): Promise<Dashboard> => (await h.app.request('/api/personal', { headers: { 'x-user': user } })).json()
async function post(input: Record<string, unknown>, status = 200, user = 'alice'): Promise<Ref> {
  const init = jsonPost({ requestId: randomUUID(), ...input })
  const response = await h.app.request('/api/personal', { ...init, headers: { ...init.headers, 'x-user': user } })
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(status)
  return body
}
function run(text: string): Run {
  return {
    requester: alice, id: randomUUID(), scope: 'private', conversationId: 'topic:one', history: [], audienceVersion: 1,
    agent: { kind: 'agent', id: 'agent:alice', ownerId: 'alice', name: 'Vivian' },
    source: { id: randomUUID(), seq: 1, version: 1, sender: { kind: 'human', id: alice.id, name: alice.name },
      text, createdAt: Date.now(), status: 'sent', conversationId: 'topic:one', mentions: [] },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  h = host()
})
afterEach(() => {
  h.personal.close()
  h.db.close()
  vi.useRealTimers()
})

test('profile and memory use the authenticated owner, track real sources and suppress withdrawn material on replay', async () => {
  const initial = await get()
  expect(initial.profile).toMatchObject({ nickname: '小雨', assistant: 'Vivian', autoMemory: true })
  const original = run('我喜欢人少的展览，周六下午想带妈妈一起去')
  h.personal.observe(original, '无关的回答')
  const [memory] = (await get()).memories
  expect(memory).toMatchObject({ text: '我喜欢人少的展览', source: { messageId: original.source.id, roomId: 'topic:one' } })
  const next = run('有展览推荐吗？')
  next.conversationId = next.source.conversationId = 'topic:two'
  expect(h.personal.context(next).instructions).toContain(memory.text)
  h.personal.observe(run('这次愿意去热闹的市集'), '')
  expect((await get()).memories).toHaveLength(1)
  const update = { action: 'memory', previous: target(memory), text: '优先下午场', requestId: 'correction' }
  const corrected = await post(update)
  expect(await post(update)).toEqual(corrected)
  await post({ ...update, text: '别的内容' }, 409)
  await post({ ...update, requestId: 'stale' }, 409)
  await post({ action: 'forget', target: corrected }, 404, 'admin')
  expect((await get('admin')).memories).toHaveLength(0)
  expect(h.personal.context(next).instructions).not.toContain(memory.text)
  const sameTopic = run('有什么推荐？')
  sameTopic.history = [original.source, { ...original.source, id: 'response', sender: original.agent, replyTo: original.source.id }]
  h.personal.context(sameTopic)
  expect(sameTopic.history).toEqual([])
  await post({ action: 'forget', target: corrected })
  restart()
  h.personal.observe(original, '')
  expect((await get()).memories).toEqual([])
  expect(h.personal.context(next).instructions).not.toContain('优先下午场')
})

test('explicit correction, forget, conflict, automatic opt-out, sensitive approval and credentials', async () => {
  const { profile, notifications } = await get()
  h.personal.observe(run('我喜欢安静'), '')
  h.personal.observe(run('我喜欢热闹'), '')
  expect((await get()).cards).toHaveLength(1)
  h.personal.context(run('以后我喜欢热闹'))
  expect((await get()).memories.map(m => m.text)).toEqual(['以后我喜欢热闹'])
  h.personal.context(run('忘记热闹'))
  await post({ action: 'settings', profile: { ...profile, autoMemory: false }, notifications, version: 0 })
  h.personal.observe(run('我喜欢人少的展览'), '')
  const sensitive = run('请记住我对花生过敏')
  h.personal.context(sensitive)
  h.personal.context(sensitive)
  h.personal.context(run('记住我的验证码是112233'))
  await post({ action: 'memory', text: '我的 API_KEY 是 123' }, 400)
  const data = await get()
  expect(data.memories).toHaveLength(0)
  expect(data.cards).toHaveLength(1)
  expect(h.personal.context(run('推荐')).instructions).not.toContain('过敏')
  await post({ action: 'approve', target: target(data.cards[0]) })
  expect(h.personal.context(run('推荐')).instructions).toContain('过敏')
  expect((await get()).cards[0]).toMatchObject({ state: 'done', text: '' })
})

test('group, ops, forged actor and revoked private access cannot read or change personal data', async () => {
  const r = run('我喜欢看展')
  for (const altered of [{ ...r, scope: 'group' as const }, { ...r, scope: 'ops' as const },
    { ...r, agent: { ...r.agent, id: 'agent:admin' } }, { ...r, source: { ...r.source, sender: r.agent } }]) {
    expect(h.personal.context(altered)).toEqual({ instructions: '', tools: [] })
    h.personal.observe(altered, '')
  }
  const tools = h.personal.context(r).tools
  const proposal = tools.find(t => t.name === 'propose_plan')!
  const signal = new AbortController().signal
  await expect(proposal.execute({ ...plan, roomId: 'group' }, signal)).rejects.toThrow()
  await proposal.execute(plan, signal)
  expect((await get()).plans).toHaveLength(0)
  const card = (await get()).cards[0]
  await post({ action: 'approve', target: target(card) })
  expect((await get()).plans[0].source).toMatchObject({ roomId: 'topic:one', messageId: r.source.id })
  h.services.chat.valid = () => false
  await expect(proposal.execute(plan, signal)).rejects.toThrow(/授权/)
  expect((await get()).memories).toEqual([])
  expect(h.events.every(e => e.startsWith('alice:personal:'))).toBe(true)
})

test('one calendar grant, offline receipt replay, stale decisions, rejected and expired operations', async () => {
  const card = await post({ action: 'calendar', event })
  const waiting = await post({ action: 'approve', target: card })
  await post({ action: 'approve', target: card }, 409)
  const newCard = await post({ action: 'calendar', event: { ...event, title: '换地点' }, previous: waiting })
  await post({ action: 'claim', target: waiting, device: 'phone' }, 409)
  const approved = await post({ action: 'approve', target: newCard })
  const claim = { action: 'claim', target: approved, device: 'phone', requestId: 'claim-a' }
  const writing = await post(claim)
  expect(await post(claim)).toEqual(writing)
  await post({ ...claim, requestId: 'claim-b', device: 'other' }, 409)
  restart()
  expect((await get()).cards.some(c => c.state === 'writing')).toBe(true)
  await post({ action: 'verify', target: writing, written: false }, 409)
  const receipt = { action: 'receipt', target: writing, device: 'phone', receipt: 'event-73', requestId: 'receipt' }
  await post({ ...receipt, device: 'other' }, 409)
  const done = await post(receipt)
  expect(await post(receipt)).toEqual(done)
  expect(await post({ ...receipt, requestId: 'resend-receipt' })).toEqual(done)
  await post({ ...receipt, receipt: 'changed' }, 409)
  expect((await get()).cards.filter(c => c.state === 'done')).toHaveLength(1)
  const declined = await post({ action: 'calendar', event })
  await post({ action: 'reject', target: declined })
  await post({ action: 'approve', target: declined }, 409)
  const expired = await post({ action: 'calendar', event })
  vi.setSystemTime(now + 4_000_000)
  h.personal.start()
  await post({ action: 'approve', target: expired }, 409)
  expect((await get()).cards.find(c => c.id === expired.id)?.state).toBe('expired')
})

test('explicit reminders bypass quiet hours, missed periods collapse and completed deliveries survive restart', async () => {
  const { profile, notifications } = await get()
  await post({ action: 'settings', profile, notifications: { ...notifications, quiet: true }, version: 0 })
  await post({ action: 'plan', plan: { ...plan, repeat: 'daily' } })
  vi.setSystemTime(now + 5 * 86_400_000)
  h.personal.start()
  expect([...h.messages.values()].map(m => m.text)).toEqual([plan.text])
  restart()
  h.personal.start()
  const { plans, runs } = await get()
  expect(runs).toHaveLength(1)
  expect(runs[0].delivery).toBe('delivered')
  expect(plans[0].next).toBe(now + 6 * 86_400_000)
  expect(h.messages.size).toBe(0)
})

test('watch uses real respond interface, quiet nonmatches, single hit, and retries only delivery', async () => {
  await post({ action: 'plan', plan: { ...plan, mode: 'watch', repeat: 'hourly', end: clock(10_800_000), condition: '有三张票' } })
  let calls = 0
  let last!: Run
  h.services.respond = async r => {
    calls++
    last = r
    expect(h.personal.valid(r)).toBe(true)
    expect(h.personal.context(r).tools).toEqual([])
    expect(h.personal.valid({ ...r, conversationId: 'group' })).toBe(false)
    return JSON.stringify({ matched: calls === 2, result: calls === 2 ? '已有三张余票' : '还没票' })
  }
  const postMessage = h.services.chat.post
  let sends = 0
  h.services.chat.post = (...args) => {
    const message = postMessage(...args)
    if (++sends === 1) throw new Error('lost ack')
    return message
  }
  h.personal.start()
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.messages.size).toBe(0)
  expect((await get()).runs[0].matched).toBe(false)
  vi.setSystemTime(now + 3600000)
  await vi.advanceTimersByTimeAsync(9000)
  expect(calls).toBe(2)
  expect(sends).toBe(2)
  expect(h.personal.valid(last)).toBe(false)
  expect(h.messages.size).toBe(1)
  expect((await get()).plans[0].status).toBe('completed')
})

test('interrupted work is reclaimed with the same request ID and stale results never commit', async () => {
  const created = await post({ action: 'plan', plan: { ...plan, mode: 'report' } })
  let resolve!: (value: string) => void
  const first = new Promise<string>(done => { resolve = done })
  h.services.respond = () => first
  h.personal.start()
  const [started] = (await get()).runs
  restart()
  h.services.respond = async r => {
    expect(r.id).toBe(started.id)
    return '恢复结果'
  }
  h.personal.start()
  resolve('旧结果')
  await vi.advanceTimersByTimeAsync(2000)
  const { runs } = await get()
  expect(runs).toHaveLength(1)
  expect(runs[0]).toMatchObject({ result: '恢复结果', planId: created.id, delivery: 'delivered' })
})

test('pause affects future slots, stop aborts in-flight work, memory and skill changes pause linked plans', async () => {
  const skill = await post({ action: 'skill', skill: { name: '选展', instructions: '筛选' } })
  const memory = await post({ action: 'memory', text: '下午场' })
  await post({ action: 'plan', plan: { ...plan, mode: 'report', repeat: 'daily', skillId: skill.id, memoryId: memory.id } })
  let signal!: AbortSignal
  h.services.respond = (_, __, s) => { signal = s; return new Promise(() => {}) }
  h.personal.start()
  const paused = await post({ action: 'control', op: 'pause', target: target((await get()).plans[0]) })
  expect(signal.aborted).toBe(false)
  await post({ action: 'control', op: 'stop', target: paused })
  expect(signal.aborted).toBe(true)
  await post({ action: 'toggleSkill', target: skill })
  await post({ action: 'control', op: 'resume', target: target((await get()).plans[0]) }, 409)
  await post({ action: 'forget', target: memory })
  expect((await get()).plans[0].reason).toContain('记忆已删除')
  await post({ action: 'control', op: 'resume', target: target((await get()).plans[0]) }, 404)
  await vi.advanceTimersByTimeAsync(3000)
  expect(h.messages.size).toBe(0)
})

test('DST gaps shift to the first valid minute and folds use only the earlier slot', () => {
  const zone = 'America/New_York'
  expect(instant('2026-03-08T02:15', zone)).toBe(Date.parse('2026-03-08T07:00Z'))
  expect(instant('2026-11-01T01:30', zone)).toBe(Date.parse('2026-11-01T05:30Z'))
  expect(nextAfter({ ...plan, zone, start: '2026-10-31T01:30', repeat: 'daily' }, Date.parse('2026-11-01T06:00Z')))
    .toBe(Date.parse('2026-11-02T06:30Z'))
})

test('quiet hours delay only proactive messages, and disabled reminders still leave a result record', async () => {
  const { profile, notifications } = await get()
  await post({ action: 'settings', profile, notifications: { ...notifications, quiet: true }, version: 0 })
  await post({ action: 'plan', plan: { ...plan, mode: 'report', repeat: 'daily' } })
  h.personal.start()
  await vi.advanceTimersByTimeAsync(1500)
  const delayed = (await get()).runs[0]
  expect(delayed.retryAt).toBe(now + 10 * 3600000)
  expect(h.messages.size).toBe(0)
  vi.setSystemTime(delayed.retryAt)
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.messages.size).toBe(1)
  await post({ action: 'settings', profile, notifications: { ...notifications, proactive: false }, version: 1 })
  vi.setSystemTime(now + 86_400_000)
  await vi.advanceTimersByTimeAsync(2000)
  expect((await get()).runs[0]).toMatchObject({ delivery: 'muted', result: '来自模型的结果' })
  expect(h.messages.size).toBe(1)
})

test('retrying a failed check keeps the same slot, editing a consumed slot cannot create a second run', async () => {
  const input = { ...plan, mode: 'report', repeat: 'daily' }
  await post({ action: 'plan', plan: input })
  const respond = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('成功')
  h.services.respond = respond
  h.personal.start()
  await vi.advanceTimersByTimeAsync(1000)
  expect((await get()).runs[0].status).toBe('queued')
  await vi.advanceTimersByTimeAsync(6000)
  const { plans, runs } = await get()
  expect(respond).toHaveBeenCalledTimes(2)
  expect(respond.mock.calls[0][0].id).not.toBe(respond.mock.calls[1][0].id)
  expect(respond.mock.calls[0][0].source.id).toBe(respond.mock.calls[1][0].source.id)
  expect(runs).toHaveLength(1)
  expect(runs[0]).toMatchObject({ status: 'succeeded', attempts: 2, result: '成功' })
  expect(runs[0].error).toBeUndefined()
  await post({ action: 'plan', plan: { ...input, text: '明天的新内容' }, previous: target(plans[0]) })
  await vi.advanceTimersByTimeAsync(3000)
  expect((await get()).runs).toHaveLength(1)
  expect((await get()).plans[0].next).toBe(now + 86_400_000)
})

test('expired opportunities stop before model execution, an ambiguous device result needs reconciliation', async () => {
  await post({ action: 'plan', plan: { ...plan, mode: 'watch', condition: '有余票', repeat: 'hourly', end: clock(120000) } })
  const card = await post({ action: 'calendar', event })
  const approved = await post({ action: 'approve', target: card })
  const claim = await post({ action: 'claim', target: approved, device: 'phone-1' })
  const unknown = await post({ action: 'receipt', target: claim, device: 'phone-1' })
  restart()
  vi.setSystemTime(now + 300000)
  const respond = vi.fn()
  h.services.respond = respond
  h.personal.start()
  await post({ action: 'claim', target: unknown, device: 'phone-2' }, 409)
  await post({ action: 'verify', target: unknown, written: true })
  const data = await get()
  expect(data.cards[0]).toMatchObject({ state: 'done', receipt: '本人已核对手机日历' })
  expect(data.plans[0].status).toBe('expired')
  expect(data.runs[0].status).toBe('expired')
  expect(respond).not.toHaveBeenCalled()
})
