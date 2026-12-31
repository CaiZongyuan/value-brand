import { Capacitor, registerPlugin } from '@capacitor/core'
import type { NativeChatAction, NativeChatFrame, NativeChatPlugin, NativeChatRow } from '../../packages/contracts/native-chat'
import { platform } from './bridge'

export function supportsNativeChat() {
  return import.meta.env?.VITE_NATIVE_CHAT === '1' && (platform === 'android' || platform === 'ios') &&
    Capacitor.isPluginAvailable('FiolyChat')
}

const chat = registerPlugin<NativeChatPlugin>('FiolyChat')
export type ComposeTool = Extract<NativeChatAction, { kind: 'compose' }>['tool']
export type ChatView = Omit<NativeChatFrame, 'protocol' | 'pageId' | 'revision' | 'base' | 'removed'>

// A running tool can be updated before the next text revision arrives.
function stepsChanged(last: NativeChatRow, current: NativeChatRow) {
  if (last.toolSteps === current.toolSteps) return false
  if (last.toolSteps?.length !== current.toolSteps?.length) return true
  return current.toolSteps?.some((step, index) => {
    const prior = last.toolSteps?.[index]
    return step.name !== prior?.name || step.status !== prior.status
  })
}

export function chatFrames(pageId: string) {
  let revision = 0
  let known = new Map<string, NativeChatRow>()
  let previous: string | undefined
  return (view: ChatView, snapshot = false): NativeChatFrame | undefined => {
    const { rows, ...controls } = view
    const next = new Map<string, NativeChatRow>()
    const changed: NativeChatRow[] = []
    for (const row of rows) {
      const last = known.get(row.id)
      const current = last && last.version > row.version ? last : row
      next.set(row.id, current)
      if (snapshot || !last || last.version !== current.version || last.name !== current.name ||
        last.text !== current.text || last.replyTo !== current.replyTo || last.canStop !== current.canStop ||
        last.canRegenerate !== current.canRegenerate || stepsChanged(last, current)) changed.push(current)
    }
    const removed = snapshot ? [] : [...known.keys()].filter(id => !next.has(id))
    const key = JSON.stringify(controls)
    if (!snapshot && !changed.length && !removed.length && key === previous) return
    known = next
    previous = key
    const base = revision
    return { protocol: 1, pageId, ...controls, revision: ++revision, ...(!snapshot && base ? { base } : {}), rows: changed, removed }
  }
}

function valid(action: NativeChatAction) {
  if (!Number.isSafeInteger(action.serial) || action.serial < 1) return false
  switch (action.kind) {
    case 'send': case 'edit': return typeof action.text === 'string'
    case 'stop': case 'regenerate': case 'reply': return typeof action.id === 'string'
    case 'read': return Number.isSafeInteger(action.seq) && action.seq > 0
    case 'navigate': return typeof action.tab === 'string'
    case 'compose': return ['add', 'voice', 'call', 'destination'].includes(action.tool)
    case 'back': case 'full': case 'earlier': case 'clearReply': case 'retry': case 'refresh': return true
    default: return false
  }
}

export function openNativeChat(receive: (action: NativeChatAction) => void, fallback: () => void, plugin = chat) {
  const pageId = crypto.randomUUID()
  const frame = chatFrames(pageId)
  let listener: Awaited<ReturnType<NativeChatPlugin['addListener']>> | undefined
  let current: ChatView | undefined
  let active = true
  let presenting = false
  let writing = false
  let serial = 0
  let gap: ReturnType<typeof setTimeout> | undefined
  const queued = new Map<number, NativeChatAction>()

  function close() {
    if (!active) return
    active = false
    clearTimeout(gap)
    if (presenting) void plugin.dismiss({ pageId }).catch(() => {})
    void listener?.remove().catch(() => {})
    queued.clear()
  }
  function failed() {
    if (!active) return
    close()
    fallback()
  }
  async function write() {
    if (!listener || writing || !current || !active) return
    writing = true
    let snapshot = false
    try {
      while (active) {
        const next = frame(current, snapshot)
        if (!next) break
        if (!presenting) {
          presenting = true
          await plugin.present(next)
        } else {
          const { resync } = await plugin.update(next)
          if (resync && snapshot) return failed()
          snapshot = resync
        }
      }
    } catch {
      failed()
    } finally {
      writing = false
    }
  }
  function handle(action: NativeChatAction) {
    if (!active || !presenting || action?.pageId !== pageId || !valid(action) || action.serial <= serial) return
    if (!queued.has(action.serial)) queued.set(action.serial, action)
    while (active && queued.has(serial + 1)) {
      const next = queued.get(++serial)!
      queued.delete(serial)
      if (next.kind === 'back' || next.kind === 'full') close()
      receive(next)
    }
    if (!queued.size) {
      clearTimeout(gap)
      gap = undefined
    } else gap ??= setTimeout(failed, 2000)
  }
  void plugin.addListener('action', handle).then(handle => {
    if (!active) return handle.remove()
    listener = handle
    void write()
  }).catch(failed)
  return {
    close,
    update(view: ChatView) {
      current = view
      void write()
    },
  }
}
