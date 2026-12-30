import type { DatabaseSync } from 'node:sqlite'

export type GatewaySubject = { id: string; kind: 'user' | 'community' | 'operations' }
export type GatewayUpdate = {
  operationId: string
  enabled: boolean
  allowedModels: string[]
  quotaDelta?: number
}
export interface ModelGateway {
  quotaPerUnit?(): Promise<number | null>
  balance(subject: GatewaySubject): Promise<number | null>
  configure(subject: GatewaySubject, policy: GatewayUpdate): Promise<void>
  credentials(subject: GatewaySubject, model: string): Promise<{ apiKey: string; baseUrl: string }>
}
export type OpenGateway = (db: DatabaseSync) => ModelGateway
