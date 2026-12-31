import type { DatabaseSync } from 'node:sqlite'
import type { Hono } from 'hono'
import type { User, Message, Participant, Profile, Draft, Attachment } from './index.ts'

export type AppEnv = { Variables: { user: User } }
export type App = Hono<AppEnv>
export type Notify = (userId: string, kind: string, key: string) => void
export interface Base {
  db: DatabaseSync
  notify: Notify
  dir: string
  community: boolean
  users: () => User[]
}
export interface Run {
  nameTopic?: boolean
  contextPolicy?: import('./agent.ts').ContextPolicy
  historyExcluded?: number
  personalSources?: Pick<import('./agent.ts').PromptSources, 'memoryCount' | 'skillCount' | 'goalCount'>
  execution?: import('./device.ts').ExecutionTarget
  id: string
  conversationId: string
  requester: User
  agent: Participant
  source: Message
  scope: 'private' | 'group' | 'ops'
  history: Message[]
  audienceVersion: number
}
export interface Chat {
  groupReaders: (roomId: string) => Map<string, number>
  main: (user: User) => string
  direct: (user: User, peerId: string) => string
  send: (user: User, roomId: string, draft: Draft) => Message
  post: (roomId: string, sender: Participant, text: string, key: string) => Message
  valid: (run: Run) => boolean
  context?: (run: Run) => AgentContext
  recordToolStep?: (run: Run, taskId: number, step: NonNullable<Message['toolSteps']>[number]) => void
  pump: () => void
  close: () => void
}
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (input: Record<string, unknown>, signal: AbortSignal) => Promise<string>
}
export interface AgentContext {
  instructions: string
  tools: ToolSpec[]
}
export type Respond = (run: Run, onText: (fullText: string) => void, signal: AbortSignal) => Promise<string>
export interface Personal {
  profile: (user: User) => Profile
  forget?: (run: Run) => boolean
  context: (run: Run) => AgentContext
  observe: (run: Run, answer: string) => void
  start: () => void
  close: () => void
}
export interface Community {
  context: (run: Run) => AgentContext
  close: () => void
}
export interface Files {
  context: (run: Run) => AgentContext
  publishDeviceFile?: (run: Run, name: string, content: string, image: boolean, signal: AbortSignal, check: () => void) => Promise<string>
  verify: (user: User, attachments: Attachment[]) => Attachment[]
  close: () => void
}
export interface Services extends Base {
  devices?: import('./device-server.ts').DeviceBroker
  chat: Chat
  personal: Personal
  communityModule?: Community
  files: Files
  respond: Respond
}
export class UserError extends Error {
  constructor(message: string, publicStatus = 400) {
    super(message)
    this.status = publicStatus
  }
  status: number
}
