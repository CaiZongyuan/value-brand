import { z } from 'zod'

export const ticketScope = {
  agentId: 'agent:events', tool: 'ticket_availability', data: 'public_event',
} as const

export const communityGrant = z.strictObject({
  name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u),
  agentId: z.literal(ticketScope.agentId), tool: z.literal(ticketScope.tool), data: z.literal(ticketScope.data),
  eventId: z.string().regex(/^[\w-]{1,64}$/), account: z.string().regex(/^[\w.-]{1,64}$/),
})
export const communityPair = z.strictObject({
  code: z.string().regex(/^[\w-]{32}$/), token: z.string().regex(/^cd_[\w-]{43}$/),
  account: communityGrant.shape.account,
})
export const pairedDevice = communityGrant.extend({ deviceId: z.uuid(), communityId: z.string().min(1), expiresAt: z.int() })
export const ticketLease = z.strictObject({ runId: z.uuid(), lease: z.uuid() })
export const ticketJob = ticketLease.extend({
  ...pairedDevice.shape, leaseUntil: z.int(), deadline: z.int(), attempt: z.int().positive(),
}).omit({ name: true, expiresAt: true })
export const ticketResult = z.strictObject({ remaining: z.int().min(0).max(1_000_000) })
export const ticketReceipt = ticketLease.extend({
  result: z.union([ticketResult, z.strictObject({ error: z.enum(['unavailable', 'invalid']) })]),
})
export const grantAction = z.strictObject({ action: z.enum(['pause', 'resume', 'revoke']), version: z.int().positive() })
export type CommunityGrant = z.infer<typeof communityGrant>
export type PairedDevice = z.infer<typeof pairedDevice>
export type TicketJob = z.infer<typeof ticketJob>
export type TicketReceipt = z.infer<typeof ticketReceipt>
export type Pairing = { deviceId: string; code: string; pairUntil: number }
export type CommunityDevicesPage = {
  devices: (PairedDevice & {
    version: number; state: 'pairing' | 'active' | 'paused' | 'revoked' | 'expired'
    lastSeen: number | null; online: boolean
  })[]
  events: { id: string; title: string; start: number }[]
  pending: { runId: string; eventId: string; deadline: number; deviceId: string | null }[]
  receipts: { runId: string; deviceId: string; attempt: number; receivedAt: number; late: boolean; result: TicketReceipt['result'] }[]
}
