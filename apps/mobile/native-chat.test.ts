import { expect, test, vi } from 'vitest'
import type { NativeChatFrame, NativeChatPlugin } from '../../packages/contracts/native-chat'
import frames from '../../tests/native-chat-frames.json'
import { chatFrames, openNativeChat, type ChatView } from './native-chat'

const [first, second] = frames as NativeChatFrame[]
function view({ protocol, pageId, base, revision, removed, ...data }: NativeChatFrame): ChatView {
  return data
}

test('shared frames include only changed rows, preserve newer versions and remove missing IDs', () => {
  const frame = chatFrames(first.pageId)
  expect(frame(view(first))).toEqual(first)
  const latest = { ...view(second), rows: [first.rows[0], second.rows[0]] }
  expect(frame(latest)).toEqual(second)
  expect(frame({ ...latest, rows: [first.rows[0], { ...first.rows[1], version: 2 }] })).toBeUndefined()
  expect(frame(latest)).toBeUndefined()
  expect(frame(view(second))).toMatchObject({ revision: 3, base: 2, rows: [], removed: ['q'] })
  expect(frame(view(second), true)).toEqual({ ...second, base: undefined, revision: 4 })
})

test('room kind, unread counts and speaker labels update independently of the message revision', () => {
  const frame = chatFrames(first.pageId)
  const group: ChatView = { ...view(first), roomKind: 'group', tabs: [
    { id: 'chat', label: '助手', selected: false }, { id: 'messages', label: '消息', selected: true, unread: 1 },
  ] }
  expect(frame(group)).toMatchObject({ roomKind: 'group', tabs: group.tabs })
  const tabs = group.tabs!.map(tab => ({ ...tab, unread: 0 }))
  expect(frame({ ...group, tabs })).toMatchObject({ base: 1, revision: 2, tabs, rows: [] })
  const renamed = { ...group.rows[1], name: 'Fio · bob的助手', text: '@林 你好' }
  expect(frame({ ...group, tabs, rows: [group.rows[0], renamed] })).toMatchObject({ base: 2, revision: 3, rows: [renamed] })
})

test('a tool completion updates its row even without a new text version', () => {
  const frame = chatFrames(first.pageId)
  const running = { ...first.rows[1], toolSteps: [{ name: 'device_time', status: 'running' as const }] }
  const done = { ...running, toolSteps: [{ name: 'device_time', status: 'done' as const }] }
  frame({ ...view(first), rows: [running] })
  expect(frame({ ...view(first), rows: [done] })?.rows).toEqual([done])
  expect(frame({ ...view(first), rows: [structuredClone(done)] })).toBeUndefined()
})

test('serializes writes, recovers gaps with the newest snapshot and detaches on bridge failure', async () => {
  const remove = vi.fn(async () => {})
  let resolve!: (result: { resync: boolean }) => void
  const pending = new Promise<{ resync: boolean }>(done => { resolve = done })
  const plugin = {
    addListener: vi.fn<NativeChatPlugin['addListener']>().mockResolvedValue({ remove }),
    present: vi.fn<NativeChatPlugin['present']>().mockResolvedValue(undefined),
    update: vi.fn<NativeChatPlugin['update']>().mockReturnValueOnce(pending).mockResolvedValue({ resync: false }),
    dismiss: vi.fn<NativeChatPlugin['dismiss']>().mockResolvedValue(undefined),
  }
  const fallback = vi.fn()
  const receive = vi.fn()
  const page = openNativeChat(receive, fallback, plugin)
  page.update(view(first))
  await vi.waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const { pageId } = plugin.present.mock.calls[0][0]
  const handle = plugin.addListener.mock.calls[0][1]
  handle({ pageId: 'stale', serial: 1, kind: 'back' })
  handle({ pageId, serial: 1, kind: 'compose', tool: 'unknown' as 'add' })
  handle({ pageId, serial: 2, kind: 'send', text: 'b' })
  expect(receive).not.toHaveBeenCalled()
  handle({ pageId, serial: 1, kind: 'edit', text: 'a' })
  handle({ pageId, serial: 2, kind: 'send', text: 'b' })
  handle({ pageId, serial: 3, kind: 'compose', tool: 'voice' })
  handle({ pageId, serial: 3, kind: 'compose', tool: 'call' })
  expect(receive.mock.calls.map(([action]) => action.kind)).toEqual(['edit', 'send', 'compose'])
  expect(receive.mock.calls[2][0].tool).toBe('voice')
  page.update(view(second))
  page.update({ ...view(second), ack: 2 })
  expect(plugin.update).toHaveBeenCalledOnce()
  resolve({ resync: true })
  await vi.waitFor(() => expect(plugin.update).toHaveBeenCalledTimes(2))
  const snapshot = plugin.update.mock.calls[1][0]
  expect(snapshot).not.toHaveProperty('base')
  expect(snapshot).toMatchObject({ pageId, revision: 3, ack: 2, rows: second.rows })
  plugin.update.mockRejectedValueOnce(new Error('closed'))
  page.update({ ...view(second), ack: 3 })
  await vi.waitFor(() => expect(fallback).toHaveBeenCalledOnce())
  page.close()
  handle({ pageId, serial: 4, kind: 'compose', tool: 'destination' })
  expect(receive).toHaveBeenCalledTimes(3)
  expect(plugin.dismiss).toHaveBeenCalledExactlyOnceWith({ pageId })
  expect(remove).toHaveBeenCalledOnce()
})
