export type MemberInvitation = {
  id: string
  createdAt: number
  expiresAt: number
  status: 'active' | 'claimed' | 'revoked' | 'expired'
}

export type RegistrationSettings = {
  instanceId: string
  mode: 'invite' | 'open'
  version: number
}

export type RegistrationPolicy = RegistrationSettings & {
  minPasswordLength: number
  maxPasswordLength: number
}
