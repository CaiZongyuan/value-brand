import type { Message } from './index.ts'

export type MobileTab = 'chat' | 'messages' | 'apps' | 'services' | 'me'

export type GardenLight = 'morning' | 'golden' | 'dusk' | 'night'
export type GardenMode = GardenLight | 'auto' | 'cycle'
export type GardenFlower = 'cosmos' | 'flax' | 'chamomile' | 'tulips' | 'pink' | 'hydrangea' | 'none'

// Asset names are keys in the signed bundle's fioly-garden.json. No URLs cross this interface.
export type NativeGarden = {
  date: string
  greeting: string
  phase: GardenLight
  mode: GardenMode
  sky: 'clear' | 'clouds' | 'cirrus' | 'stars'
  views: ('alpine' | 'forest' | 'lake')[]
  left: GardenFlower
  right: GardenFlower
  weather: 'fair' | 'mist' | 'rain' | 'snow'
  pet?: 'bonbon' | 'dew' | 'iris' | 'coral'
  petName?: string
  hint?: string
  notice?: string
  resume?: string
  moving: boolean
  reduced: boolean
  prompts: { label: string; text: string }[]
}

export type GardenAction =
  | { kind: 'garden'; op: 'continue' | 'style' | 'profile' | 'follow' | 'topics' | 'newTopic' | 'pet' | 'wake' }
  | { kind: 'garden'; op: 'light'; mode: GardenMode }
  | { kind: 'garden'; op: 'prompt'; index: number }

export type NativeVoice = {
  id: string
  mode: 'dictate' | 'live'
  phase: 'preparing' | 'listening' | 'finishing' | 'ended' | 'muted'
  status: string
  preview: string
  sent?: string
  reply?: string
  playing: boolean
  speaking: boolean
  pet?: NativeGarden['pet']
  reduced: boolean
  level: number
}

export type NativeVoiceAction =
  | { kind: 'dictate'; op: 'start'; id: string; start: number; end: number }
  | { kind: 'dictate'; op: 'send' | 'edit' | 'cancel'; id: string }
  | { kind: 'call'; op: 'mute' | 'unmute' | 'end' | 'stop'; id: string }
  | { kind: 'narrate'; op: 'start' | 'pause' | 'resume' | 'stop'; id: string }
  | { kind: 'automatic'; enabled: boolean }

// Only the current device's copy is projected. The original Markdown stays in row.text.
export type NativeChecklist =
  | { state: 'loading' | 'available' }
  | {
    state: 'ready'
    revision: number
    title: string
    items: { id: string; text: string; checked: boolean }[]
    draft: string
    saved: boolean
    pending: boolean
    error?: 'save' | 'conflict'
  }

export type NativeChecklistAction = { kind: 'checklist'; id: string } & (
  | { op: 'use' }
  | ({ revision: number } & (
    | { op: 'check'; itemId: string; checked: boolean }
    | { op: 'remove'; itemId: string }
    | { op: 'draft' | 'add'; text: string }
    | { op: 'save' | 'retry' | 'reload' }
  ))
)

// This is the local, trusted chat surface. Account, routing and execution credentials stay with the caller.
export type NativeChatRow = Pick<Message, 'id' | 'seq' | 'version' | 'text' | 'status' | 'replyTo' | 'attachments' | 'toolSteps'> & {
  mine: boolean
  name: string
  canStop: boolean
  canRegenerate: boolean
  checklist?: NativeChecklist
  narration?: 'idle' | 'playing' | 'paused'
}

// A snapshot replaces all rows. A patch only applies when base equals the last accepted revision.
// Every frame carries fresh controls and the last consumed action serial, even for an unchanged draft.
export type NativeChatFrame = {
  protocol: 1
  pageId: string
  revision: number
  base?: number
  rows: NativeChatRow[]
  removed: string[]
  title: string
  roomKind?: 'main' | 'topic' | 'direct' | 'group'
  tabs?: { id: MobileTab; label: string; selected: boolean; unread?: number }[]
  locale: 'zh-CN' | 'en'
  dark: boolean
  garden: boolean
  light?: GardenLight
  home?: NativeGarden
  voice?: NativeVoice
  automatic?: boolean
  connection: string
  target: string
  earlier: boolean
  draft: { text: string; pending: boolean; retry: boolean; replyTo?: string }
  ack: number
  error?: string
}

// Serials start at 1 per page. Keep local composing text until the frame acknowledges its edit.
// A close request waits for the owner to dismiss the page after committing the last draft.
export type NativeChatAction = { pageId: string; serial: number } & (
  | NativeChecklistAction
  | GardenAction
  | NativeVoiceAction
  | { kind: 'edit' | 'send'; text: string }
  | { kind: 'stop' | 'regenerate' | 'reply'; id: string }
  | { kind: 'read'; seq: number }
  | { kind: 'compose'; tool: 'add' | 'voice' | 'call' | 'destination' }
  | { kind: 'navigate'; tab: MobileTab }
  | { kind: 'back' | 'full' | 'earlier' | 'clearReply' | 'retry' | 'refresh' }
)

export interface NativeChatPlugin {
  capabilities?(): Promise<{ checklist?: number; garden?: number; voice?: number }>
  present(frame: NativeChatFrame): Promise<void>
  update(frame: NativeChatFrame): Promise<{ resync: boolean }>
  dismiss(options: { pageId: string; afterPaint?: boolean }): Promise<void>
  addListener(event: 'action', receive: (action: NativeChatAction) => void): Promise<{ remove(): Promise<void> }>
}
