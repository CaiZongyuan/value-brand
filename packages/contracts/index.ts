export type Role = 'user' | 'admin'
export const speechVoices = ['katy', 'rick'] as const
export type VoiceProfile = { id: string; name: string }
export type SpeechInput = { text: string; speaker?: string }
export const voiceSampleRate = 24000
export const voiceSampleSeconds = 20

export function speechLanguage(text: string): 'zh' | 'en' {
  return /\p{Script=Han}/u.test(text) ? 'zh' : 'en'
}
export type User = { id: string; name: string; email: string; role: Role }
export type Participant = { id: string; kind: 'human' | 'agent'; name: string; ownerId?: string }
export type RoomKind = 'main' | 'topic' | 'direct' | 'group' | 'ops'
export type Conversation = {
  id: string
  kind: RoomKind
  title: string
  updatedAt: number
  members: Participant[]
  audienceVersion?: number
  unread: number
  preview: string
  ownerId: string
}
export type Attachment = { id: string; name: string; mime: string; size: number }
export type Message = {
  voiceCall?: true
  localApp?: true
  execution?: import('./device.ts').ExecutionTarget
  id: string
  conversationId: string
  seq: number
  version: number
  createdAt: number
  sender: Participant
  text: string
  status: 'sent' | 'streaming' | 'stopped' | 'failed'
  mentions: string[]
  replyTo?: string
  runId?: string
  attachments?: Attachment[]
  toolSteps?: { name: string; status: 'running' | 'done' | 'failed' }[]
}
export type Draft = {
  voiceCall?: true
  execution?: import('./device.ts').ExecutionTarget
  text: string
  clientMessageId: string
  mentions?: string[]
  replyTo?: string
  attachments?: Attachment[]
}
export type Change = { seq: number; kind: string; key: string }
export type SyncPage = { changes: Change[]; cursor: number; more: boolean }
export type Profile = {
  assistant: string
  nickname: string
  tone: string
  instructions: string
  autoMemory: boolean
}
export type CalendarEvent = { id: string; title: string; start: string; end: string; location?: string }
export type Api = <T>(path: string, init?: RequestInit) => Promise<T>

/** Feature views get a session-scoped client. All paths include /api. */
export interface ViewProps {
  api: Api
  user: User
  profile: Profile
  community: boolean
  revision: number
  agentRevision?: number
  pollRevision?: number
  refresh: () => void
  openRoom: (id: string, messageId?: string) => void
  toast: (message: string) => void
  writeCalendar: (event: CalendarEvent & { expires?: number; claimExpires?: number }) => Promise<string>
}

export const jsonPost = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export * from './business.ts'
export * from './business-definition.ts'
export * from './knowledge.ts'
export * from './analytics.ts'
export * from './files.ts'
