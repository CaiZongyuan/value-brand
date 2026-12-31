import { z } from 'zod'
import { jsonPost, type Api } from './index.ts'

export const appointmentPath = '/api/community/appointments'
export const appointmentAdminPath = '/api/community/admin/appointments'
export const appointmentToolName = 'community_appointment'
export const appointmentPlugin = 'community.appointments'

const id = z.string().min(1).max(160)
const revision = z.int().nonnegative()
const start = z.int().positive().max(253402300799999).multipleOf(60_000)

// Only the host supplies the session-bound action and caller. Isolated content can suggest a target.
export const appointmentIntent = z.strictObject({
  action: z.enum(['apply', 'approve']),
  appointmentId: z.uuid().optional(),
  contentVersion: revision.optional(),
})

const source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('button') }),
  z.strictObject({ kind: z.literal('assistant'), runId: id, callId: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('project'), projectId: id, version: z.int().positive() }),
])

const command = z.strictObject({
  actorId: id, grantId: z.uuid(), memberVersion: revision, coachVersion: revision,
  contentVersion: revision, start, counterpart: z.string().min(1).max(256),
  action: z.enum(['apply', 'approve']), appointmentId: z.uuid().nullable(), expectedVersion: revision,
})

export const appointmentReview = z.strictObject({ source, command })
export const appointmentSubmission = appointmentReview.extend({ requestId: z.uuid(), confirmed: z.literal(true) })
export const appointmentSettings = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('publish'), contentVersion: revision, start }),
  z.strictObject({ action: z.literal('disable'), contentVersion: revision }),
  z.strictObject({ action: z.literal('assign'), memberId: id, coachId: id.nullable(), version: revision }),
])

export type AppointmentCommand = z.infer<typeof command>
export type AppointmentSource = z.infer<typeof source>
export type AppointmentSettings = z.infer<typeof appointmentSettings>
export type AppointmentTicket = { requestId: string; expiresAt: number }
export type AppointmentReceipt = { id: string; start: number; status: 'pending' | 'approved'; version: number }
export type AppointmentRecord = Omit<AppointmentReceipt, 'status'> & {
  contentVersion: number
  status: 'pending' | 'approved' | 'revoked' | 'full'
  role: 'member' | 'coach'
  counterpart: string
}
export type AppointmentPublication = { enabled: boolean; contentVersion: number; start: number | null }
export type AppointmentPage = AppointmentPublication & {
  coach: string | null
  actions: AppointmentCommand[]
  records: AppointmentRecord[]
}
export type AppointmentAdmin = AppointmentPublication & {
  people: { id: string; name: string }[]
  members: { id: string; name: string; coachId: string | null; version: number }[]
}

export function appointmentChoices(page: AppointmentPage, actorId: string, input: unknown) {
  const intent = appointmentIntent.safeParse(input)
  if (!page.enabled || !intent.success) return []
  const { action, appointmentId, contentVersion } = intent.data
  return page.actions.filter(item => item.actorId === actorId && item.action === action &&
    (appointmentId === undefined || item.appointmentId === appointmentId) &&
    (contentVersion === undefined || item.contentVersion === contentVersion))
}

export async function prepareAppointment(api: Api, source: AppointmentSource, command: AppointmentCommand, signal: AbortSignal) {
  signal.throwIfAborted()
  const scope = appointmentReview.parse({ source, command })
  const ticket = await api<AppointmentTicket>(appointmentPath + '/prepare', { ...jsonPost(scope), signal })
  const body = jsonPost({ ...scope, requestId: ticket.requestId, confirmed: true })
  return async () => {
    signal.throwIfAborted()
    return api<AppointmentReceipt>(appointmentPath, { ...body, signal })
  }
}
