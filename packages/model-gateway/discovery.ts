import { z } from 'zod'
import type { GatewayModel, NewApiChannel } from '../contracts/new-api.ts'
import { loadCatalog } from './catalog.ts'

const priceList = z.object({
  success: z.literal(true),
  data: z.array(z.object({
    model_name: z.string(), enable_groups: z.array(z.string()), supported_endpoint_types: z.array(z.string()).nullable(),
  })).max(10000),
})

// Generic OpenAI channels also report the chat endpoint for some specialized models.
const nonChat = /(^|[-._/])(embeddings?|rerank(?:er)?|whisper|tts|dall-e|images?|moderation|transcribe|sora|realtime)([-._/]|$)/i
function chatId(id: string) {
  return id.length > 0 && id.length <= 256 && !/[\s,?#\\]/.test(id) && !id.includes('://') && !nonChat.test(id)
}

export function discoverModels(pricing: unknown, channels?: NewApiChannel[]): GatewayModel[] {
  const rows = priceList.parse(pricing).data
  const active = new Set(channels?.filter(channel => channel.enabled).flatMap(channel => channel.models))
  const models = new Map<string, GatewayModel['api']>()
  for (const row of rows) {
    const id = row.model_name
    if (!chatId(id) || (channels && !active.has(id))) continue
    if (!row.enable_groups.some(group => group === 'default' || group === 'all')) continue
    const formats = row.supported_endpoint_types ?? []
    if (formats.includes('openai')) models.set(id, 'openai-completions')
    else if (formats.includes('anthropic')) models.set(id, 'anthropic-messages')
    else if (formats.includes('openai-response')) models.set(id, 'openai-responses')
  }
  // New API can cache /pricing for a minute. Reconcile freshly saved, single-group channels immediately.
  const priced = new Set(rows.map(row => row.model_name))
  for (const channel of channels ?? []) {
    if (!channel.enabled || !channel.editable || channel.provider === 'other') continue
    for (const id of channel.models) {
      if (!chatId(id) || priced.has(id)) continue
      models.set(id, channel.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions')
    }
  }
  return [...models.keys()].sort().map(id => ({ id, api: models.get(id)! }))
}

export function gatewayCatalog(models: GatewayModel[], preferred: string | null, env = process.env) {
  const configured: Array<{ id: string }> = JSON.parse(env.MODEL_CATALOG?.trim() || '[]')
  const overrides = new Map(configured.map(item => [item.id, item]))
  const entries = models.map(model => ({ ...model, ...overrides.get(model.id) }))
  const defaultId = [preferred, env.MODEL_ID, models[0]?.id].find(id => id && models.some(item => item.id === id))
  const source = { MODEL_CATALOG: JSON.stringify(entries), MODEL_ID: defaultId ?? '' }
  const catalog = loadCatalog({ ...env, ...source, MODEL_GATEWAY: 'new-api' })
  if (catalog.models.length !== entries.length) throw new Error('Invalid model capabilities')
  return { catalog, source }
}
