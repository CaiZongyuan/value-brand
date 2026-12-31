import { expect, test, vi } from 'vitest'
import type { NativeChatFrame, NativeChatPlugin, NativeGarden } from '../../packages/contracts/native-chat'
import frames from '../../tests/native-chat-frames.json'
import home from '../../tests/native-garden.json'
import voices from '../../tests/native-voice.json'
import { chatFrames, openNativeChat, type ChatView } from './native-chat'

const [first, second] = frames as NativeChatFrame[]
function view({ protocol, pageId, base, revision, removed, ...data }: NativeChatFrame): ChatView {
  return data
}

test('garden frames negotiate once and malformed or retired actions cannot consume a valid command', async () => {
  const plugin = {
    capabilities: vi.fn(async () => ({ garden: 1 })),
    addListener: vi.fn<NativeChatPlugin['addListener']>().mockResolvedValue({ remove: async () => {} }),
    present: vi.fn<NativeChatPlugin['present']>().mockResolvedValue(undefined),
    update: vi.fn<NativeChatPlugin['update']>().mockResolvedValue({ resync: false }),
    dismiss: vi.fn<NativeChatPlugin['dismiss']>().mockResolvedValue(undefined),
  }
  const receive = vi.fn()
  const page = openNativeChat(receive, vi.fn(), plugin)
  const initial = { ...view(first), rows: [], earlier: false, home: home as NativeGarden }
  page.update(initial)
  await vi.waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const { pageId } = plugin.present.mock.calls[0][0]
  const send = plugin.addListener.mock.calls[0][1]
  const command = { kind: 'garden' as const, pageId, serial: 1 }
  send({ ...command, op: 'invalid' as 'continue' })
  send({ ...command, op: 'prompt', index: -1 })
  send({ ...command, op: 'prompt', index: 0.5 })
  send({ ...command, op: 'light', mode: 'invalid' as 'auto' })
  send({ ...command, op: 'wake', pageId: 'retired' })
  expect(receive).not.toHaveBeenCalled()
  send({ ...command, op: 'light', mode: 'cycle' })
  send({ ...command, op: 'prompt', index: 1 })
  expect(receive).toHaveBeenCalledExactlyOnceWith({ ...command, op: 'light', mode: 'cycle' })
  page.update({ ...initial, ack: 1, home: { ...initial.home, mode: 'cycle' } })
  expect(plugin.capabilities).toHaveBeenCalledOnce()
  expect(plugin.update.mock.calls[0][0]).toMatchObject({ base: 1, revision: 2, rows: [], home: { mode: 'cycle' } })
  page.close()
  send({ ...command, serial: 2, op: 'newTopic' })
  expect(receive).toHaveBeenCalledOnce()
})

test('a host without a garden capability detaches the listener before any presentation', async () => {
  const remove = vi.fn(async () => {})
  const plugin = {
    addListener: vi.fn<NativeChatPlugin['addListener']>().mockResolvedValue({ remove }),
    present: vi.fn<NativeChatPlugin['present']>(), update: vi.fn<NativeChatPlugin['update']>(), dismiss: vi.fn<NativeChatPlugin['dismiss']>(),
  }
  const fallback = vi.fn()
  const page = openNativeChat(vi.fn(), fallback, plugin)
  page.update({ ...view(first), rows: [], earlier: false, home: home as NativeGarden })
  await vi.waitFor(() => expect(fallback).toHaveBeenCalledOnce())
  expect(plugin.present).not.toHaveBeenCalled()
  expect(remove).toHaveBeenCalledOnce()
})

test('voice controls and narration change independently from the message version', () => {
  const frame = chatFrames(first.pageId)
  const row = { ...second.rows[0], narration: 'idle' as const }
  const initial = { ...view(first), rows: [first.rows[0], row], automatic: true }
  frame(initial)
  for (const voice of voices as NonNullable<NativeChatFrame['voice']>[]) {
    expect(frame({ ...initial, voice })).toMatchObject({ rows: [], voice })
  }
  const playing = { ...row, narration: 'playing' as const }
  expect(frame({ ...initial, rows: [first.rows[0], playing], automatic: false })).toMatchObject({ rows: [playing], automatic: false })
  expect(frame(initial)).toMatchObject({ rows: [row], automatic: true })
})

test('voice negotiation tolerates legacy plugins and rejects malformed commands before advancing the serial', async () => {
  const plugin = {
    capabilities: vi.fn<NonNullable<NativeChatPlugin['capabilities']>>().mockRejectedValue(new Error('old plugin')),
    addListener: vi.fn<NativeChatPlugin['addListener']>().mockResolvedValue({ remove: async () => {} }),
    present: vi.fn<NativeChatPlugin['present']>().mockResolvedValue(undefined),
    update: vi.fn<NativeChatPlugin['update']>().mockResolvedValue({ resync: false }),
    dismiss: vi.fn<NativeChatPlugin['dismiss']>().mockResolvedValue(undefined),
  }
  const ready = vi.fn()
  const receive = vi.fn()
  const page = openNativeChat(receive, vi.fn(), plugin, ready)
  page.update(view(first))
  await vi.waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith(false))
  const fire = plugin.addListener.mock.calls[0][1]
  const command = { pageId: plugin.present.mock.calls[0][0].pageId, serial: 1, id: 'capture' }
  fire({ ...command, kind: 'dictate', op: 'start', start: 3, end: 2 })
  fire({ ...command, kind: 'dictate', op: 'start', start: -1, end: 0 })
  fire({ ...command, kind: 'dictate', op: 'start', start: 0, end: 0.1 })
  fire({ ...command, kind: 'dictate', op: 'send', id: '' })
  fire({ ...command, kind: 'call', op: 'start' as 'mute' })
  fire({ ...command, kind: 'narrate', op: 'send' as 'start' })
  fire({ ...command, kind: 'automatic', enabled: 1 as unknown as boolean })
  expect(receive).not.toHaveBeenCalled()
  fire({ ...command, kind: 'compose', tool: 'call' })
  expect(receive).toHaveBeenCalledOnce()
  page.close()
})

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

test('Kyoto checklist changes independently of the stored reply and the conversation draft', () => {
  const [, , initial, patch] = frames as NativeChatFrame[]
  const frame = chatFrames(initial.pageId)
  expect(frame(view(initial))).toEqual(initial)
  expect(frame({ ...view(patch), rows: [initial.rows[0], ...patch.rows] })).toEqual(patch)
  const checked = patch.rows[0]
  if (checked.checklist?.state !== 'ready') throw new Error('Expected a local list')
  const draft = { ...checked, checklist: { ...checked.checklist, draft: '充电器和线', pending: true } }
  expect(frame({ ...view(patch), rows: [initial.rows[0], draft] })).toMatchObject({ rows: [draft], revision: 3, base: 2 })
  expect(frame({ ...view(patch), rows: [initial.rows[0], draft] })).toBeUndefined()
})

test('native checklist actions require supported operations and bounded fields before consuming a serial', async () => {
  const initial = frames[2] as NativeChatFrame
  const plugin = {
    capabilities: vi.fn(async () => ({ checklist: 1 })),
    addListener: vi.fn<NativeChatPlugin['addListener']>().mockResolvedValue({ remove: async () => {} }),
    present: vi.fn<NativeChatPlugin['present']>().mockResolvedValue(undefined),
    update: vi.fn<NativeChatPlugin['update']>().mockResolvedValue({ resync: false }),
    dismiss: vi.fn<NativeChatPlugin['dismiss']>().mockResolvedValue(undefined),
  }
  const receive = vi.fn()
  const page = openNativeChat(receive, vi.fn(), plugin)
  page.update(view(initial))
  await vi.waitFor(() => expect(plugin.present).toHaveBeenCalledOnce())
  const { pageId } = plugin.present.mock.calls[0][0]
  const send = plugin.addListener.mock.calls[0][1]
  const command = { pageId, serial: 1, kind: 'checklist' as const, id: 'pack', revision: 1 }
  send({ ...command, op: 'draft', text: 'x'.repeat(241) })
  send({ ...command, op: 'check', itemId: '', checked: true })
  send({ ...command, op: 'add', revision: 0, text: 'invalid' })
  expect(receive).not.toHaveBeenCalled()
  send({ ...command, op: 'add', text: '充电器' })
  send({ ...command, op: 'add', text: '重复' })
  expect(receive).toHaveBeenCalledExactlyOnceWith({ ...command, op: 'add', text: '充电器' })
  page.close()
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
