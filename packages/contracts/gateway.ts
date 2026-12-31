import type { DatabaseSync } from 'node:sqlite'
import type { GatewayMode, ModelCost } from './agent.ts'

export type ModelProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
export type DirectChannel = {
  id: string
  version: number
  name: string
  baseUrl: string
  api: ModelProtocol
  enabled: boolean
  models: { id: string; cost?: ModelCost }[]
}
export type DirectSettings = { channels: DirectChannel[]; defaultModel: string | null; version: number }

export type PendingModelCall = {
  attemptId: string
  callId: string
  subject: string
  startedAt: number
  mode: GatewayMode | null
  channel: string | null
  upstream: string | null
  api: ModelProtocol | null
  reserved: number
  reservedMicros: number
  cost?: ModelCost
  hasResult: boolean
}
export type ModelReceipt = { attemptId: string; receiptId: string } & (
  | { outcome: 'not-charged' }
  | { outcome: 'charged'; input: number; output: number; cacheRead?: number; cacheWrite?: number; costMicros?: number }
)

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
