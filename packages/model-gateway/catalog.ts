import { ZAI_MODELS } from '@earendil-works/pi-ai/providers/zai.models'
import { z } from 'zod'
import { reasoningLevels, type GatewayMode, type ModelOption } from '../contracts/agent.ts'
import { UserError } from '../contracts/server.ts'

export const reasoning = z.enum(reasoningLevels)
const mapping = z.string().max(64).nullable().optional()
const price = z.number().nonnegative()
const entry = z.object({
  id: z.string().min(1).max(256).regex(/^[^\s?#\\]+$/).refine(id => !id.includes('://')),
  label: z.string().min(1).max(256).optional(),
  name: z.string().optional(),
  contextWindow: z.int().positive().optional(),
  maxTokens: z.int().positive().optional(),
  // Local Pi serializes the normalized catalog before the server loads it again.
  usesDefaultMaxTokens: z.boolean().optional(),
  minQuota: z.int().positive().optional(),
  cost: z.object({ input: price, output: price, cacheRead: price.optional(), cacheWrite: price.optional(),
    requestUsd: price.optional(), quotaPerUnit: z.int().positive().optional() }).optional(),
  levels: z.array(reasoning).nonempty().optional(),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: z.object({
    off: mapping, minimal: mapping, low: mapping, medium: mapping, high: mapping, xhigh: mapping, max: mapping,
  }).optional(),
  api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).optional(),
  baseUrl: z.string().optional(),
  compat: z.object({
    supportsReasoningEffort: z.boolean().optional(),
    forceAdaptiveThinking: z.boolean().optional(),
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  }).optional(),
})

export type CatalogModel = ModelOption & Pick<z.infer<typeof entry>, 'thinkingLevelMap' | 'baseUrl' | 'compat' | 'cost'> & {
  api: NonNullable<z.infer<typeof entry>['api']>
  maxTokens: number
  usesDefaultMaxTokens?: boolean
  minQuota?: number
  channelId?: string
  channelName?: string
  channelVersion?: number
  upstream?: string
}
export type Catalog = {
  mode: GatewayMode
  models: CatalogModel[]
  apiKey?: string
  channelKeys?: Map<string, string>
  disableThinking?: string
}

export function directKey(catalog: Catalog, model: CatalogModel) {
  return model.channelId ? catalog.channelKeys?.get(model.channelId) : catalog.apiKey
}

// Only these four fields may cross the server boundary.
export function publicModel({ id, label, contextWindow, levels }: CatalogModel): ModelOption {
  return { id, label, contextWindow, levels }
}

export function endpoint(anthropic: boolean, configured: string) {
  const invalid = new UserError('模型服务地址配置有误，请联系管理员。', 503)
  if (!URL.canParse(configured)) throw invalid
  const url = new URL(configured)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid
  if (!anthropic && url.pathname === '/') url.pathname = '/v1'
  const base = url.href.replace(/\/+$/, '')
  return anthropic ? base.replace(/\/v1$/, '') : base
}

export function minimumQuota(env: NodeJS.ProcessEnv) {
  const value = env.NEW_API_MIN_QUOTA?.trim() || '1'
  const quota = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(quota) || quota <= 0) {
    throw new UserError('模型网关最低额度配置有误。', 503)
  }
  return quota
}

export function loadCatalog(env: NodeJS.ProcessEnv = process.env): Catalog {
  const provider = env.MODEL_PROVIDER?.trim() || 'openai'
  const defaultId = env.MODEL_ID?.trim()
  const mode = env.MODEL_GATEWAY?.trim() || (provider === 'development' && !defaultId ? 'mock' : 'direct')
  if (mode === 'mock') {
    return { mode, models: [{ id: 'faux-1', label: '开发回显', levels: ['off'], api: 'openai-completions',
      contextWindow: 128000, maxTokens: 16384 }] }
  }
  const invalid = new UserError('模型目录配置有误，请联系管理员。', 503)
  if (mode !== 'direct' && mode !== 'new-api') throw invalid
  if (provider !== 'openai' && provider !== 'anthropic') throw invalid
  const floor = mode === 'new-api' ? minimumQuota(env) : 1
  let entries: unknown = defaultId ? [{ id: defaultId }] : []
  if (env.MODEL_CATALOG?.trim()) {
    try {
      entries = JSON.parse(env.MODEL_CATALOG)
    } catch {
      throw invalid
    }
  }
  if (!Array.isArray(entries)) throw invalid
  const models: CatalogModel[] = []
  const ids = new Set<string>()
  const apiKey = mode === 'direct' ? env.MODEL_API_KEY?.trim() : undefined
  for (const value of entries) {
    const parsed = entry.safeParse(value)
    if (!parsed.success) throw invalid
    const item = parsed.data
    if (mode === 'new-api' && item.id.includes(',')) throw invalid
    if (ids.has(item.id) || (apiKey && item.id === apiKey)) throw invalid
    ids.add(item.id)
    const api = item.api ?? (provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions')
    const name = item.id.slice(item.id.lastIndexOf('/') + 1).toLowerCase()
    const glm = api === 'openai-completions' && Object.hasOwn(ZAI_MODELS, name)
      ? ZAI_MODELS[name as keyof typeof ZAI_MODELS] : undefined
    if (glm && !item.levels && item.reasoning !== false && item.compat?.supportsReasoningEffort !== false) {
      // Flash has a native thinking.type switch separate from the effort map.
      item.reasoning = true
      const explicit = item.thinkingLevelMap
      item.thinkingLevelMap = { ...glm.thinkingLevelMap, ...explicit }
      if (name === 'glm-5.3-flash' && explicit?.off === undefined) item.thinkingLevelMap.off = 'none'
    }
    const anthropic = api === 'anthropic-messages'
    const url = item.baseUrl || env.MODEL_BASE_URL?.trim() || (anthropic ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')
    const baseUrl = mode === 'direct' ? endpoint(anthropic, url) : undefined
    const supported = reasoningLevels.filter(level => {
      if (item.levels && !item.levels.includes(level)) return false
      if (item.thinkingLevelMap?.[level] === null) return false
      if (level === 'off') return true
      if (item.reasoning === false || (!item.reasoning && !item.levels)) return false
      if (!item.levels && (level === 'minimal' || level === 'xhigh' || level === 'max') && !item.thinkingLevelMap?.[level]) return false
      return !(api === 'openai-completions' && item.compat?.supportsReasoningEffort === false)
    })
    if (!supported.length) continue
    // Pi otherwise clamps an explicitly enabled extended level to the closest mapped effort.
    for (const level of ['xhigh', 'max'] as const) {
      if (supported.includes(level)) {
        item.thinkingLevelMap ??= {}
        item.thinkingLevelMap[level] ??= level
      }
    }
    const label = item.label || item.name || item.id
    const defaultMaxTokens = supported.some(level => level !== 'off') ? 32768 : 2048
    const model: CatalogModel = {
      id: item.id, label: label.includes('://') || label === apiKey ? item.id : label,
      api, baseUrl, levels: supported, contextWindow: item.contextWindow ?? 32768,
      ...(mode === 'new-api' && { minQuota: Math.max(floor, item.minQuota ?? 1) }),
      maxTokens: item.maxTokens ?? defaultMaxTokens,
      usesDefaultMaxTokens: item.maxTokens === undefined || (item.usesDefaultMaxTokens === true && item.maxTokens === defaultMaxTokens),
      thinkingLevelMap: item.thinkingLevelMap, compat: item.compat, cost: item.cost,
    }
    if (item.id === defaultId) models.unshift(model)
    else models.push(model)
  }
  if (defaultId && !models.some(model => model.id === defaultId)) throw invalid
  return { mode, models, apiKey, disableThinking: env.MODEL_DISABLE_THINKING }
}
