import type { GatewayMode, ModelOption } from './agent.ts'
import type { User } from './index.ts'

export const levels = ['free', 'vip', 'pro'] as const
export type MemberLevel = typeof levels[number]
export type Plan = {
  level: MemberLevel
  allowedModels: string[]
  dailyTokens: number | null
  dailyBudgetMicros: number | null
  priceMicros: number | null
}
export type MembershipPolicy = { version: number; enabled: boolean; plans: Plan[] }
export type DailyUsage = {
  usedTokens: number; reservedTokens: number; usedMicros: number; reservedMicros: number; resetsAt: number
}
export type Upgrade = { id: string; level: 'vip' | 'pro'; requestedAt: number }
export type Member = {
  user: User
  level: MemberLevel
  expiresAt: number | null
  version: number
  managed: boolean
  pending: Upgrade | null
}
export type Membership = Member & { policyVersion: number; plans: Plan[]; models: Pick<ModelOption, 'id' | 'label'>[]; usage: DailyUsage }
export type MembershipAdmin = {
  policy: MembershipPolicy
  models: (ModelOption & { priced: boolean })[]
  mode: GatewayMode
  members: Member[]
}
export type MemberChange = {
  operationId: string
  version: number
  action: 'set' | 'extend' | 'approve' | 'decline'
  level: MemberLevel
  days: number
  requestId?: string
}

export const membershipPath = '/api/membership'
export const membershipAdminPath = '/api/admin/membership'
