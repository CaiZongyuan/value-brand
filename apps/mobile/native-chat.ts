import { Capacitor, registerPlugin } from '@capacitor/core'
import type { GardenAction, NativeChatAction, NativeChatFrame, NativeChatPlugin, NativeChatRow, NativeChecklistAction, NativeVoiceAction } from '../../packages/contracts/native-chat'
import { listLimits } from '../../packages/light-apps/limits'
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
        last.canRegenerate !== current.canRegenerate || last.checklist !== current.checklist ||
        last.narration !== current.narration || stepsChanged(last, current)) changed.push(current)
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

function validChecklist(action: NativeChecklistAction) {
  if (typeof action.id !== 'string' || !action.id) return false
  if (action.op === 'use') return true
  if (!Number.isSafeInteger(action.revision) || action.revision < 1) return false
  switch (action.op) {
    case 'check': return typeof action.itemId === 'string' && !!action.itemId && typeof action.checked === 'boolean'
    case 'remove': return typeof action.itemId === 'string' && !!action.itemId
    case 'draft': case 'add': return typeof action.text === 'string' && action.text.length <= listLimits.item
    case 'save': case 'retry': case 'reload': return true
    default: return false
  }
}

function validGarden(action: GardenAction) {
  switch (action.op) {
    case 'light': return ['auto', 'cycle', 'morning', 'golden', 'dusk', 'night'].includes(action.mode)
    case 'prompt': return Number.isSafeInteger(action.index) && action.index >= 0
    case 'continue': case 'style': case 'profile': case 'follow': case 'topics': case 'newTopic': case 'pet': case 'wake': return true
    default: return false
  }
}

function validVoice(action: NativeVoiceAction) {
  if (action.kind === 'automatic') return typeof action.enabled === 'boolean'
  if (typeof action.id !== 'string' || !action.id.trim()) return false
  switch (action.kind) {
    case 'dictate':
      if (action.op !== 'start') return ['send', 'edit', 'cancel'].includes(action.op)
      return Number.isSafeInteger(action.start) && Number.isSafeInteger(action.end) && action.start >= 0 && action.end >= action.start
    case 'call': return ['mute', 'unmute', 'stop', 'end'].includes(action.op)
    case 'narrate': return ['start', 'pause', 'resume', 'stop'].includes(action.op)
  }
}

function valid(action: NativeChatAction) {
  if (!Number.isSafeInteger(action.serial) || action.serial < 1) return false
  switch (action.kind) {
    case 'garden': return validGarden(action)
    case 'dictate': case 'call': case 'narrate': case 'automatic': return validVoice(action)
    case 'checklist': return validChecklist(action)
    case 'send': case 'edit': return typeof action.text === 'string'
    case 'stop': case 'regenerate': case 'reply': return typeof action.id === 'string'
    case 'read': return Number.isSafeInteger(action.seq) && action.seq > 0
    case 'navigate': return typeof action.tab === 'string'
    case 'compose': return ['add', 'voice', 'call', 'destination'].includes(action.tool)
    case 'back': case 'full': case 'earlier': case 'clearReply': case 'retry': case 'refresh': return true
    default: return false
  }
}

export function openNativeChat(receive: (action: NativeChatAction) => void, fallback: () => void, plugin = chat,
  voiceReady?: (enabled: boolean) => void, presented?: () => void) {
  const pageId = crypto.randomUUID()
  const frame = chatFrames(pageId)
  let listener: Awaited<ReturnType<NativeChatPlugin['addListener']>> | undefined
  let current: ChatView | undefined
  let active = true
  let presenting = false
  let writing = false
  let capabilities: Awaited<ReturnType<NonNullable<NativeChatPlugin['capabilities']>>> | undefined
  let serial = 0
  let gap: ReturnType<typeof setTimeout> | undefined
  const queued = new Map<number, NativeChatAction>()

  function close(afterPaint = false) {
    if (!active) return
    active = false
    clearTimeout(gap)
    if (presenting) {
      const dismiss = () => void plugin.dismiss(afterPaint ? { pageId, afterPaint } : { pageId }).catch(() => {})
      // Layout cleanup runs before all destination nodes have been inserted into the WebView.
      if (afterPaint) queueMicrotask(dismiss)
      else dismiss()
    }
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
        if (!capabilities && (current.home || current.rows.some(row => row.checklist))) {
          capabilities = await plugin.capabilities?.()
          if (!active) return
          if (!capabilities) return failed()
        }
        if (capabilities) {
          if (current.home && capabilities.garden !== 1) return failed()
          if (capabilities.checklist !== 1 && current.rows.some(row => row.checklist)) return failed()
        }
        const next = frame(current, snapshot)
        if (!next) break
        if (!presenting) {
          presenting = true
          await plugin.present(next)
          if (active) presented?.()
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
  async function listen() {
    const subscription = await plugin.addListener('action', handle)
    if (!active) return subscription.remove()
    listener = subscription
    if (voiceReady) {
      try { capabilities = await plugin.capabilities?.() ?? {} } catch { capabilities = {} }
      if (!active) return
      voiceReady(capabilities.voice === 1)
    }
    void write()
  }
  void listen().catch(failed)
  return {
    close,
    update(view: ChatView) {
      current = view
      void write()
    },
  }
}
