import { z } from 'zod'
import type { ModelCost } from '../contracts/agent.ts'
import type { GatewayModel, NewApiChannel } from '../contracts/new-api.ts'
import { loadCatalog } from './catalog.ts'

const amount = z.number().nonnegative().nullish().catch(undefined)
const priceList = z.object({
  success: z.literal(true),
  group_ratio: z.object({ default: amount }).optional().catch(undefined),
  data: z.array(z.object({
    model_name: z.string(), enable_groups: z.array(z.string()), supported_endpoint_types: z.array(z.string()).nullable(),
    quota_type: amount, model_ratio: amount, completion_ratio: amount, cache_ratio: amount,
    create_cache_ratio: amount, model_price: amount,
  })).max(10000),
})

type Price = z.infer<typeof priceList>['data'][number]

function rates(row: Price, group: number | null | undefined, unit: number | null): ModelCost | undefined {
  if (group == null || !unit) return
  if (row.quota_type === 1 && row.model_price != null) {
    return { input: 0, output: 0, requestUsd: row.model_price * group, quotaPerUnit: unit }
  }
  if (row.quota_type !== 0 || row.model_ratio == null || row.completion_ratio == null) return
  const input = row.model_ratio * group * 1_000_000 / unit
  return { input, output: input * row.completion_ratio, quotaPerUnit: unit,
    cacheRead: input * (row.cache_ratio ?? 1), cacheWrite: input * (row.create_cache_ratio ?? 1) }
}

// Generic OpenAI channels also report the chat endpoint for some specialized models.
const nonChat = /(^|[-._/])(embeddings?|rerank(?:er)?|whisper|tts|dall-e|images?|moderation|transcribe|sora|realtime)([-._/]|$)/i
export function chatId(id: string) {
  return id.length > 0 && id.length <= 256 && !/[\s,?#\\]/.test(id) && !id.includes('://') && !nonChat.test(id)
}

export function discoverModels(pricing: unknown, channels?: NewApiChannel[], unit: number | null = null): GatewayModel[] {
  const { data: rows, group_ratio } = priceList.parse(pricing)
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
  const priced = new Map(rows.map(row => [row.model_name, rates(row, group_ratio?.default, unit)]))
  for (const channel of channels ?? []) {
    if (!channel.enabled || !channel.editable || channel.provider === 'other') continue
    for (const id of channel.models) {
      if (!chatId(id) || priced.has(id)) continue
      models.set(id, channel.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions')
    }
  }
  return [...models.keys()].sort().map(id => ({ id, api: models.get(id)!, cost: priced.get(id) }))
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
