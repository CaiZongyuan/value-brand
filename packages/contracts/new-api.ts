import type { ModelCost } from './agent.ts'

export type ChannelProvider = 'openai' | 'anthropic'
export type NewApiChannel = {
  id: number
  name: string
  provider: ChannelProvider | 'other'
  baseUrl: string
  models: string[]
  enabled: boolean
  editable: boolean
  revision: string
}
export type ChannelEdit = {
  operationId: string
  id?: number
  revision?: string
  name: string
  provider: ChannelProvider
  baseUrl: string
  models: string[]
  enabled: boolean
  apiKey?: string
}
export type NewApiStatus = {
  consoleUrl: string | null
  channels: NewApiChannel[]
  canManage: boolean
  canPrice?: boolean
  autoSync: boolean
  intervalSeconds: number
  lastSyncAt: number | null
  error: string | null
  models: string[]
  defaultModel: string | null
}
export type GatewayModel = { id: string; api: 'openai-completions' | 'anthropic-messages' | 'openai-responses'; cost?: ModelCost }
export type PriceChange = { model: string; previous: number | null; priceUsd: number | null }
export type UpstreamQuery = { provider: ChannelProvider; baseUrl: string; apiKey: string } | { id: number; revision: string }
export interface ChannelManager {
  list(): Promise<NewApiChannel[]>
  upstreamModels?(input: UpstreamQuery, authorize: () => void): Promise<string[]>
  save(input: ChannelEdit, authorize: () => void): Promise<void>
}
