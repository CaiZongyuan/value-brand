import type { CalendarEvent, Profile, Role } from '../contracts/index.ts'

export type Source = { roomId: string; messageId?: string; at: number; via: 'settings' | 'chat' | 'automatic' }
export type Ref = { id: string; version: number }
export type Entry = Ref & { source: Source; updated: number }
export type Preferences = {
  proactive: boolean
  quiet: boolean
  from: string
  until: string
  zone: string
}
export type Settings = { profile: Profile; notifications: Preferences; version: number }
export type Memory = Entry & { text: string; topic: string }
export type SkillInput = { name: string; instructions: string }
export type Skill = Entry & SkillInput & { enabled: boolean }
export type PlanInput = {
  text: string
  mode: 'reminder' | 'report' | 'watch'
  repeat: 'once' | 'hourly' | 'daily' | 'weekly'
  start: string
  zone: string
  end?: string
  condition?: string
  skillId?: string
  memoryId?: string
}
export type GoalInput = Omit<PlanInput, 'mode' | 'condition' | 'repeat'> & {
  repeat: Exclude<PlanInput['repeat'], 'once'>
  steps: string[]
}
export type GoalStep = { text: string; completedAt?: number; blocker?: string }
type GoalSchedule = Omit<GoalInput, 'steps'> & { mode: 'goal'; steps: GoalStep[]; condition?: never }
export type Plan = Entry & (PlanInput | GoalSchedule) & {
  status: 'active' | 'paused' | 'completed' | 'cancelled' | 'expired' | 'failed'
  next: number | null
  deadline?: number
  inputVersion?: number
  skillVersion?: number
  reason?: string
  matched?: boolean
}
export type Goal = Extract<Plan, { mode: 'goal' }>
export type Proposal =
  | { kind: 'memory'; text: string; previous?: Ref; replaces?: string }
  | { kind: 'calendar'; event: CalendarEvent }
  | { kind: 'plan'; plan: PlanInput }
  | { kind: 'goal'; goal: GoalInput; previous?: Ref; skillVersion?: number; memoryVersion?: number }
  | { kind: 'skill'; skill: SkillInput }
export type Card = Entry & Proposal & {
  state: 'pending' | 'rejected' | 'expired' | 'waiting' | 'writing' | 'unknown' | 'done' | 'cancelled'
  expires: number
  device?: string
  claimVersion?: number
  receipt?: string
  approvedAt?: number
}
export type PendingCard = Card & { currentGoal?: Goal; skillName?: string; memoryText?: string }
export const receiptTimeout = 60_000
export type Execution = {
  id: string
  requestId?: string
  planId: string
  planVersion: number
  role?: Role
  memoryIds?: string[]
  scheduled: number
  manual: boolean
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired'
  attempts: number
  retryAt: number
  started?: number
  finished?: number
  error?: string
  result?: string
  matched?: boolean
  delivery?: 'pending' | 'delivered' | 'muted' | 'failed' | 'cancelled'
  sends: number
  messageId?: string
  deliveredAt?: number
}
export type Dashboard = Settings & {
  memories: Memory[]
  skills: Skill[]
  plans: Plan[]
  cards: PendingCard[]
  runs: Execution[]
}
export type Attention = {
  decisions: number
  device?: 'waiting' | 'writing' | 'unknown'
  issues: number
  deadlines: number
  running: number
  nextChange: number
}
export const openCard = (card: Card) => ['pending', 'waiting', 'writing', 'unknown'].includes(card.state)
export const activeRun = (run: Execution) => run.status === 'queued' || run.status === 'running'
export const frequencies = { once: '仅一次', hourly: '每小时', daily: '每天', weekly: '每周' }
export const modes = { reminder: '定时提醒', report: '助手汇总', watch: '条件巡检' }
