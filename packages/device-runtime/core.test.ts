import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, it, vi } from 'vitest'
import type { DeviceCall, DeviceHooks, DeviceJob, DeviceOutcome, DeviceStepResult } from '../contracts/device.ts'
import { runLoop } from './core.ts'

const job: DeviceJob = {
  runId: 'run', roomId: 'room', deviceId: 'phone', lease: 'host-only', allowHandoff: false,
  prompt: '查看日历和群组', tools: ['calendar_busy', 'groups'].map(name => ({
    name, description: name, parameters: { type: 'object', properties: { date: { type: 'string' } } },
  })),
}
const signal = new AbortController().signal
const calendar = { id: 'server/first', name: 'calendar_busy', args: { date: '2026-12-29' } }
const groups = { id: 'server/second', name: 'groups', args: {} }
const turn = (text: string, ...calls: DeviceCall[]): DeviceStepResult => ({ kind: 'turn', turn: { text, calls } })
const result = (text: string, error = false): DeviceStepResult => ({ kind: 'result', result: { text, error } })

it.each([true, false])('uses the negotiated execution location for a web tool (local=%s)', async onDevice => {
  const call = { id: 'web', name: 'web_search', args: { query: 'Kyoto' } }
  const spec = { name: call.name, description: 'search', parameters: { type: 'object' },
    ...(onDevice && { local: true as const }) }
  const local = vi.fn<DeviceHooks['local']>().mockResolvedValue({ text: 'approved result' })
  const step = vi.fn<DeviceHooks['step']>().mockResolvedValueOnce(turn('', call))
    .mockResolvedValueOnce(result('search results')).mockResolvedValueOnce(turn('done')).mockResolvedValueOnce({ kind: 'done' })
  await runLoop(new MemoryStorage(), { ...job, tools: [spec] }, { local, step }, signal)
  expect(local).toHaveBeenCalledTimes(onDevice ? 1 : 0)
  expect(step.mock.calls[1][0]).toEqual({ kind: 'tool', callId: 'web', ...(onDevice && { local: { text: 'approved result' } }) })
})

it('persists actual Pi tool tasks and only the authoritative results in the SQLite transcript', async () => {
  using directory = mkdtempDisposableSync(join(import.meta.dirname, '.test-'))
  const path = join(directory.path, 'run.sqlite')
  const local = vi.fn<DeviceHooks['local']>().mockResolvedValue({ text: 'host preview' })
  const step = vi.fn<DeviceHooks['step']>()
    .mockResolvedValueOnce(turn('检查中', calendar, groups))
    .mockResolvedValueOnce(result('approved summary'))
    .mockResolvedValueOnce(result('permission denied', true))
    .mockResolvedValueOnce(turn('重新查询', { ...groups, id: 'server/third' }))
    .mockResolvedValueOnce(result('two groups'))
    .mockResolvedValueOnce(turn('已完成'))
    .mockResolvedValueOnce({ kind: 'done' })

  await runLoop(await openNodeSqliteStorage(path), job, { local, step }, signal)
  expect(local).toHaveBeenCalledExactlyOnceWith(calendar)
  expect(step.mock.calls.flat()).toEqual([
    { kind: 'generate', round: 0 },
    { kind: 'tool', callId: calendar.id, local: { text: 'host preview' } },
    { kind: 'tool', callId: groups.id },
    { kind: 'generate', round: 1 },
    { kind: 'tool', callId: 'server/third' },
    { kind: 'generate', round: 2 },
    { kind: 'finish' },
  ])

  const storage = await openNodeSqliteStorage(path)
  try {
    const { items: tasks } = await storage.scanTasks({ kind: 'pi.tool' }, 10, undefined, context)
    expect(tasks).toHaveLength(3)
    const conversationId = tasks[0].conversationId
    const { items } = await storage.scanEntries({ conversationId, order: 'ascending' }, 20, undefined, context)
    const messages = items.flatMap(entry => entry.model ?? [])
    expect(messages.filter(message => message.role === 'toolResult')).toMatchObject([
      { toolCallId: calendar.id, content: [{ text: 'approved summary' }], isError: false },
      { toolCallId: groups.id, content: [{ text: 'permission denied' }], isError: true },
      { toolCallId: 'server/third', content: [{ text: 'two groups' }] },
    ])
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: [{ text: '已完成' }] })
    expect(JSON.stringify(items)).not.toMatch(/host preview|host-only/)
  } finally {
    await storage.close(context)
  }
  await expect(runLoop(await openNodeSqliteStorage(path), job, { local, step }, signal)).rejects.toThrow('新数据库')
  expect(step).toHaveBeenCalledTimes(7)
})

it('replays a lost tool receipt on a fresh claim without another local approval', async () => {
  const local = vi.fn<DeviceHooks['local']>().mockResolvedValue({ text: '拒绝', error: true })
  const step = vi.fn<DeviceHooks['step']>()
    .mockResolvedValueOnce(turn('', calendar))
    .mockRejectedValueOnce(new Error('lost acknowledgement'))
    .mockResolvedValueOnce(turn('', { ...calendar, completed: true }))
    .mockResolvedValueOnce(result('已拒绝', true))
    .mockResolvedValueOnce(turn('已结束'))
    .mockResolvedValueOnce({ kind: 'done' })
  await expect(runLoop(new MemoryStorage(), job, { local, step }, signal)).rejects.toThrow('lost acknowledgement')
  expect(step).toHaveBeenCalledTimes(2)
  await runLoop(new MemoryStorage(), { ...job, lease: 'new' }, { local, step }, signal)
  expect(local).toHaveBeenCalledOnce()
  expect(step.mock.calls.flat()).toEqual([
    { kind: 'generate', round: 0 }, { kind: 'tool', callId: calendar.id, local: { text: '拒绝', error: true } },
    { kind: 'generate', round: 0 }, { kind: 'tool', callId: calendar.id },
    { kind: 'generate', round: 1 }, { kind: 'finish' },
  ])
})

it('cancels while approval is pending, closes storage and ignores a late approval', async () => {
  const storage = new MemoryStorage()
  const close = vi.spyOn(storage, 'close')
  const controller = new AbortController()
  const step = vi.fn<DeviceHooks['step']>().mockResolvedValue(turn('', calendar))
  let approve: (value: DeviceOutcome) => void
  const local = vi.fn(() => new Promise<DeviceOutcome>(resolve => { approve = resolve }))
  const task = runLoop(storage, job, { local, step }, controller.signal)
  await vi.waitFor(() => expect(local).toHaveBeenCalledOnce())
  controller.abort()
  await expect(task).rejects.toMatchObject({ name: 'AbortError' })
  expect(close).toHaveBeenCalledOnce()
  approve!({ text: 'late' })
  await Promise.resolve()
  expect(step).toHaveBeenCalledOnce()
})

it('bounds an unresponsive relay and closes Pi without retrying the generation', async () => {
  const storage = new MemoryStorage()
  const close = vi.spyOn(storage, 'close')
  const step = vi.fn(() => new Promise<DeviceStepResult>(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const task = runLoop(storage, job, { step, local: vi.fn() }, signal)
    await vi.waitFor(() => expect(step).toHaveBeenCalledOnce())
    vi.advanceTimersByTime(180_000)
    await expect(task).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(close).toHaveBeenCalledOnce()
    expect(step).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['duplicate call ID', turn('', calendar, calendar)],
  ['invalid parameters', turn('', { ...calendar, args: { date: {} } }, groups)],
  ['unknown tool', turn('', { ...calendar, name: 'unregistered' })],
  ['oversized turn', turn('x'.repeat(2 * 1024 * 1024))],
  ['invalid generation receipt', result('wrong kind')],
] as const)('stops before another RPC for %s', async (_reason, reply) => {
  const step = vi.fn<DeviceHooks['step']>().mockResolvedValue(reply)
  const local = vi.fn<DeviceHooks['local']>()
  await expect(runLoop(new MemoryStorage(), job, { local, step }, signal)).rejects.toThrow()
  expect(step).toHaveBeenCalledOnce()
  expect(local).not.toHaveBeenCalled()
})

it('requires a done receipt after a tool-free turn', async () => {
  const step = vi.fn<DeviceHooks['step']>().mockResolvedValue(turn('answer'))
  await expect(runLoop(new MemoryStorage(), { ...job, tools: [] }, { local: vi.fn(), step }, signal))
    .rejects.toThrow('完成回执')
  expect(step.mock.calls.flat()).toEqual([{ kind: 'generate', round: 0 }, { kind: 'finish' }])
})
