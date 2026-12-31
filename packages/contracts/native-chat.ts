import type { Message } from './index.ts'

export type MobileTab = 'chat' | 'messages' | 'apps' | 'services' | 'me'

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
  | { kind: 'edit' | 'send'; text: string }
  | { kind: 'stop' | 'regenerate' | 'reply'; id: string }
  | { kind: 'read'; seq: number }
  | { kind: 'compose'; tool: 'add' | 'voice' | 'call' | 'destination' }
  | { kind: 'navigate'; tab: MobileTab }
  | { kind: 'back' | 'full' | 'earlier' | 'clearReply' | 'retry' | 'refresh' }
)

export interface NativeChatPlugin {
  capabilities?(): Promise<{ checklist?: number }>
  present(frame: NativeChatFrame): Promise<void>
  update(frame: NativeChatFrame): Promise<{ resync: boolean }>
  dismiss(options: { pageId: string }): Promise<void>
  addListener(event: 'action', receive: (action: NativeChatAction) => void): Promise<{ remove(): Promise<void> }>
}
