import {
  createModels,
  createProvider,
  lazyStream,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type Models,
  type Provider,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type FauxContentBlock,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'
import { ZAI_MODELS } from '@earendil-works/pi-ai/providers/zai.models'
import {
  MODEL_APIS,
  MODEL_INPUT_MODALITIES,
  PROTOCOL_VERSION,
  REASONING_LEVELS,
  RPC_ERROR_CODES,
  RpcError,
  type CatalogBuiltinModel,
  type CatalogModelsParams,
  type CatalogModelsResult,
  type CatalogValidationItem,
  type GatewayMode,
  type MockScriptStep,
  type ModelApi,
  type ModelConfig,
  type ModelInputModality,
  type ReasoningLevel,
  type TurnMessage,
  type TurnPurpose,
  type UsageSummary,
} from './protocol.ts'

const DEVELOPMENT_MAX_TOKENS = 16_384
const DEFAULT_NON_REASONING_MAX_TOKENS = 2_048
const DEFAULT_REASONING_MAX_TOKENS = 32_768
const DEFAULT_ANSWER_CAP = 2_048
const DEFAULT_REASONING_ANSWER_CAP = 20_480

export interface ClassifiedModelError {
  code: string
  status: number
  message: string
  reason: string
  recoverable: boolean
}

export function normalizeEndpoint(anthropic: boolean, configured: string): string {
  if (!URL.canParse(configured)) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, '模型服务地址配置有误，请联系管理员。', { status: 503 })
  }
  const url = new URL(configured)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, '模型服务地址配置有误，请联系管理员。', { status: 503 })
  }
  if (!anthropic && url.pathname === '/') url.pathname = '/v1'
  const base = url.href.replace(/\/+$/, '')
  return anthropic ? base.replace(/\/v1$/, '') : base
}

export function resolveGatewayMode(config: ModelConfig, env: NodeJS.ProcessEnv = process.env): GatewayMode {
  if (config.mode) return config.mode
  const envMode = env.MODEL_GATEWAY?.trim()
  if (envMode === 'mock' || envMode === 'direct' || envMode === 'new-api') return envMode
  if (env.MODEL_PROVIDER?.trim() === 'development' && !env.MODEL_ID?.trim()) return 'mock'
  return 'direct'
}

export function findZaiModel(id: string) {
  const short = id.slice(id.lastIndexOf('/') + 1).toLowerCase()
  return Object.hasOwn(ZAI_MODELS, short)
    ? ZAI_MODELS[short as keyof typeof ZAI_MODELS]
    : undefined
}

function buildMockMessageFromStep(step: MockScriptStep): AssistantMessage {
  const blocks: FauxContentBlock[] = []
  if (step.thinking) blocks.push(fauxThinking(step.thinking))
  if (step.text) blocks.push(fauxText(step.text))
  if (step.toolCalls?.length) {
    for (const tc of step.toolCalls) {
      blocks.push(fauxToolCall(tc.name, tc.arguments as JsonObject, tc.id ? { id: tc.id } : undefined))
    }
  }
  const stopReason = step.stopReason ?? (step.toolCalls?.length ? 'toolUse' : 'stop')
  return fauxAssistantMessage(blocks.length ? blocks : [fauxText('')], {
    stopReason,
    ...(step.errorMessage ? { errorMessage: step.errorMessage } : {}),
  })
}

export function resolveInputModalities(
  config: Pick<ModelConfig, 'input' | 'inputModalities'>,
  fallback?: readonly ModelInputModality[],
): ModelInputModality[] {
  const raw = config.input ?? config.inputModalities
  if (Array.isArray(raw)) {
    const filtered: ModelInputModality[] = []
    for (const item of raw) {
      if (
        typeof item === 'string' &&
        (MODEL_INPUT_MODALITIES as readonly string[]).includes(item) &&
        !filtered.includes(item as ModelInputModality)
      ) {
        filtered.push(item as ModelInputModality)
      }
    }
    if (filtered.length > 0) return filtered
  }
  if (fallback && fallback.length > 0) {
    const filtered: ModelInputModality[] = []
    for (const item of fallback) {
      if (
        (MODEL_INPUT_MODALITIES as readonly string[]).includes(item) &&
        !filtered.includes(item)
      ) {
        filtered.push(item)
      }
    }
    if (filtered.length > 0) return filtered
  }
  return ['text']
}

function extractLastUserText(transcript: TranscriptContext, supportsImage: boolean): string {
  for (let i = transcript.messages.length - 1; i >= 0; i--) {
    const msg = transcript.messages[i]
    if (msg.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    return msg.content
      .map(block => {
        if (block.type === 'text') return block.text
        return supportsImage
          ? `[image:${block.mimeType}:${block.data.length}]`
          : '(image omitted: model does not support images)'
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function buildMockProvider(config: ModelConfig): Provider {
  const modelId = config.id || 'faux-1'
  const inputModalities = resolveInputModalities(config)
  const supportsImage = inputModalities.includes('image')
  const faux = fauxProvider({
    provider: 'development',
    tokensPerSecond: config.mockTokensPerSecond ?? 200,
    models: [{
      id: modelId,
      name: config.label ?? '开发回显',
      reasoning: Boolean(config.reasoning || config.mockThinking || config.mockScript?.some(s => s.thinking)),
      input: inputModalities,
      contextWindow: config.contextWindow ?? 128_000,
      maxTokens: config.maxTokens ?? DEVELOPMENT_MAX_TOKENS,
    }],
  })

  if (config.mockScript && config.mockScript.length > 0) {
    const steps: FauxResponseStep[] = config.mockScript.map(step => buildMockMessageFromStep(step))
    faux.setResponses(steps)
  } else if (
    config.mockResponse !== undefined ||
    config.mockThinking !== undefined ||
    (config.mockToolCalls && config.mockToolCalls.length > 0)
  ) {
    const single = buildMockMessageFromStep({
      text: config.mockResponse,
      thinking: config.mockThinking,
      toolCalls: config.mockToolCalls,
    })
    faux.setResponses([single])
  } else {
    faux.setResponses([
      (transcript: TranscriptContext) => {
        const lastUser = extractLastUserText(transcript, supportsImage)
        return fauxAssistantMessage('【开发模式 · 回显】' + lastUser.slice(0, 500))
      },
    ])
  }

  return faux.provider
}

export interface BuildModelOptions {
  config: ModelConfig
  reasoning?: ReasoningLevel
  purpose?: TurnPurpose
  clampToContext?: boolean
  maxTokensOverride?: number
  requestId?: string
  headers?: Record<string, string>
  env?: NodeJS.ProcessEnv
  onUsage?: (usage: UsageSummary) => void
}

export interface BuiltWorkerModel {
  models: Models
  model: Model<string>
  mode: GatewayMode
  qualifiedModel: string
}

export function buildWorkerModel(options: BuildModelOptions): BuiltWorkerModel {
  const { config, purpose, clampToContext, maxTokensOverride, requestId, headers } = options
  const env = options.env ?? process.env
  const reasoning = options.reasoning ?? 'off'
  const mode = resolveGatewayMode(config, env)

  let baseProvider: Provider
  let upstreamId = config.upstream ?? config.id

  if (mode === 'mock') {
    baseProvider = buildMockProvider(config)
    upstreamId = baseProvider.getModels()[0].id
  } else {
    const api: ModelApi = config.api ?? 'openai-completions'
    if (!MODEL_APIS.includes(api)) {
      throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, `Unsupported model API: ${String(api)}`)
    }
    const anthropic = api === 'anthropic-messages'
    const providerId = anthropic ? 'anthropic' : 'openai'
    const rawUrl = config.baseUrl ?? env.MODEL_BASE_URL?.trim() ??
      (anthropic ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')
    const baseUrl = normalizeEndpoint(anthropic, rawUrl)
    const host = new URL(baseUrl).hostname
    const apiKey = config.apiKey ?? env.MODEL_API_KEY?.trim() ?? ''

    if (mode === 'direct' && !apiKey && (anthropic || host === 'api.openai.com')) {
      throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, '尚未配置模型服务密钥，请联系管理员。', { status: 503 })
    }

    const zai = api === 'openai-completions' ? findZaiModel(upstreamId) : undefined
    let thinkingLevelMap = config.thinkingLevelMap
    let effectiveReasoning = config.reasoning
    if (
      zai &&
      !config.levels &&
      config.reasoning !== false &&
      config.compat?.supportsReasoningEffort !== false
    ) {
      effectiveReasoning = true
      const explicit = config.thinkingLevelMap
      thinkingLevelMap = { ...zai.thinkingLevelMap, ...explicit }
      const short = upstreamId.slice(upstreamId.lastIndexOf('/') + 1).toLowerCase()
      if (short === 'glm-5.3-flash' && explicit?.off === undefined) {
        thinkingLevelMap.off = 'none'
      }
    }

    const levels: ReasoningLevel[] = config.levels && config.levels.length > 0
      ? config.levels
      : effectiveReasoning
        ? [...REASONING_LEVELS.filter(l => {
          if (thinkingLevelMap?.[l] === null) return false
          if (l === 'off') return true
          if ((l === 'minimal' || l === 'xhigh' || l === 'max') && !thinkingLevelMap?.[l]) return false
          return true
        })]
        : ['off']

    const thinking = levels.some(level => level !== 'off')
    const glm = api === 'openai-completions' && /(?:^|\/)glm[-_.0-9]/i.test(upstreamId)
    const disableRaw = config.disableThinking ?? env.MODEL_DISABLE_THINKING
    const disableFlag = disableRaw === true || disableRaw === '1' || disableRaw === 'true'
    const disableUnset = disableRaw === undefined || disableRaw === ''
    const useTemplate = api === 'openai-completions' && !glm && !thinking && (
      disableFlag ||
      (disableUnset && (/qwen/i.test(upstreamId) || ['localhost', '127.0.0.1', '[::1]'].includes(host)))
    )

    const defaultMaxTokens = thinking ? DEFAULT_REASONING_MAX_TOKENS : DEFAULT_NON_REASONING_MAX_TOKENS
    const baseMaxTokens = config.maxTokens ?? defaultMaxTokens
    const isDevelop = purpose === 'widget-develop' || purpose === 'widget-project'
    const maxTokens = isDevelop && (config.usesDefaultMaxTokens ?? config.maxTokens === undefined)
      ? Math.max(baseMaxTokens, DEVELOPMENT_MAX_TOKENS)
      : baseMaxTokens

    const finalThinkingMap = thinking && levels.includes('off')
      ? { off: 'none', ...thinkingLevelMap }
      : thinkingLevelMap

    const piModel: Model<typeof api> = {
      id: config.id,
      name: config.label ?? config.id,
      provider: providerId,
      baseUrl,
      api,
      reasoning: thinking || glm || useTemplate,
      input: resolveInputModalities(config, zai?.input as readonly ModelInputModality[] | undefined),
      contextWindow: config.contextWindow ?? zai?.contextWindow ?? 32_768,
      maxTokens,
      thinkingLevelMap: finalThinkingMap,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: anthropic
        ? {
          supportsMessageThreads: false,
          forceAdaptiveThinking: config.compat?.forceAdaptiveThinking,
        }
        : api === 'openai-responses'
          ? { supportsStore: false }
          : {
            supportsStore: false,
            supportsDeveloperRole: false,
            supportsReasoningEffort: config.compat?.supportsReasoningEffort ?? thinking,
            maxTokensField: config.compat?.maxTokensField ??
              (host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'),
            ...(glm && { thinkingFormat: 'zai' as const }),
            ...(useTemplate && {
              thinkingFormat: 'chat-template' as const,
              chatTemplateKwargs: { enable_thinking: false },
            }),
          },
    }

    const streams = {
      'anthropic-messages': anthropicMessagesApi,
      'openai-completions': openAICompletionsApi,
      'openai-responses': openAIResponsesApi,
    }

    baseProvider = createProvider({
      id: providerId,
      baseUrl,
      models: [piModel],
      api: streams[api](),
      auth: {
        apiKey: {
          name: providerId,
          async resolve() {
            return { auth: { apiKey: apiKey || 'local' } }
          },
        },
      },
    })
  }

  const baseModel = baseProvider.getModels()[0]
  const qualifiedModel = `${baseModel.provider}/${baseModel.id}`
  const models = createModels()
  const mergedHeaders: Record<string, string> = {
    ...(config.headers ?? {}),
    ...(headers ?? {}),
    ...(requestId ? { 'X-Client-Request-Id': requestId } : {}),
  }

  const shouldClamp = clampToContext ?? (purpose === 'widget-develop' || purpose === 'widget-project')
  const isDevelop = purpose === 'widget-develop' || purpose === 'widget-project'

  models.setProvider({
    ...baseProvider,
    streamSimple(model, transcript, streamOptions) {
      return lazyStream(model, async () => {
        streamOptions?.signal?.throwIfAborted()

        const answerCap = isDevelop ? DEVELOPMENT_MAX_TOKENS : DEFAULT_ANSWER_CAP
        const desiredCap = maxTokensOverride ?? streamOptions?.maxTokens ??
          Math.min(model.maxTokens, reasoning === 'off' ? answerCap : DEFAULT_REASONING_ANSWER_CAP)
        let outputLimit = Math.min(model.maxTokens, desiredCap)

        if (shouldClamp) {
          outputLimit = clampMaxTokensToContext(model, transcript, outputLimit)
          if (outputLimit <= 1) {
            throw new RpcError(
              RPC_ERROR_CODES.MODEL_ERROR,
              '轻应用内容超出模型上下文，请精简源码或切换模型。',
              { status: 422, reason: 'context_overflow' },
            )
          }
        }

        const effectiveHeaders = {
          ...mergedHeaders,
          ...(streamOptions?.headers ?? {}),
        }

        const effectiveModel = mode === 'mock'
          ? { ...model, maxTokens: outputLimit }
          : { ...model, id: upstreamId, maxTokens: outputLimit }

        return baseProvider.streamSimple(effectiveModel, transcript, {
          ...streamOptions,
          maxTokens: outputLimit,
          maxRetries: 0,
          headers: effectiveHeaders,
          async fetch(url, init) {
            streamOptions?.signal?.throwIfAborted()
            return fetch(url, { ...init, redirect: 'error' })
          },
        })
      }, {
        onEvent(event) {
          if (options.onUsage && (event.type === 'done' || event.type === 'error')) {
            const msg = event.type === 'done' ? event.message : event.error
            options.onUsage(extractUsage(msg.usage, qualifiedModel))
          }
        },
      }, streamOptions?.signal)
    },
  })

  return { models, model: baseModel, mode, qualifiedModel }
}

export function extractUsage(usage: Usage | undefined, model: string): UsageSummary {
  if (!usage) {
    return {
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: null,
    }
  }
  const input = usage.input + usage.cacheRead + usage.cacheWrite
  const total = usage.totalTokens || input + usage.output
  const hasCost = usage.cost.total > 0 || Boolean(usage.cost.totalFromProvider)
  return {
    model,
    inputTokens: input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    ...(usage.reasoning !== undefined && { reasoningTokens: usage.reasoning }),
    totalTokens: total,
    costUsd: hasCost ? usage.cost.total : null,
    ...(usage.cost.totalFromProvider !== undefined && { costFromProvider: usage.cost.totalFromProvider }),
  }
}

export function toPiMessages(messages: TurnMessage[], model: Model<string>): Message[] {
  const zeroUsage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }

  return messages.map((item): Message => {
    const timestamp = item.timestamp ?? Date.now()
    if (item.role === 'user') {
      return { role: 'user', content: item.content, timestamp }
    }
    if (item.role === 'assistant') {
      const content = typeof item.content === 'string'
        ? [{ type: 'text' as const, text: item.content }]
        : item.content.map(block => {
          if (block.type === 'toolCall') {
            return {
              type: 'toolCall' as const,
              id: block.id,
              name: block.name,
              arguments: block.arguments as JsonObject,
            }
          }
          return block
        })
      return {
        role: 'assistant',
        content,
        api: item.api ?? model.api,
        provider: item.provider ?? model.provider,
        model: item.model ?? model.id,
        stopReason: item.stopReason ?? 'stop',
        usage: zeroUsage,
        timestamp,
      }
    }
    const content = typeof item.content === 'string'
      ? [{ type: 'text' as const, text: item.content }]
      : item.content
    return {
      role: 'toolResult',
      toolCallId: item.toolCallId,
      toolName: item.toolName,
      content,
      isError: Boolean(item.isError),
      timestamp,
    }
  })
}

/**
 * Sanitizes upstream provider errors so credentials, echoed prompts, or internal URLs
 * never cross the worker boundary. Mirrors `modelFailure` in `packages/agent/model.ts`.
 */
export function classifyModelError(reason: string, detail?: unknown): ClassifiedModelError {
  const raw = typeof detail === 'string' ? detail : ''
  if (reason === 'aborted') {
    return { code: 'cancelled', status: 499, message: '已停止回复。', reason, recoverable: false }
  }
  if (reason === 'interrupted') {
    return {
      code: 'unanswered',
      status: 409,
      message: '上次模型调用因进程中断未确认结果，请核对计费后恢复。',
      reason,
      recoverable: true,
    }
  }
  if (reason === 'turn_limit') {
    return { code: 'turn_limit', status: 422, message: '已达到工具轮次上限，请缩小问题范围后重试。', reason, recoverable: false }
  }
  if (/\b(401|403)\b|authentication|api key/i.test(raw)) {
    return { code: 'auth_failed', status: 502, message: '模型服务认证失败，请联系管理员。', reason, recoverable: false }
  }
  if (/\b429\b|rate limit/i.test(raw)) {
    return { code: 'rate_limited', status: 503, message: '模型服务繁忙，请稍后重试。', reason, recoverable: true }
  }
  if (/timeout|timed out/i.test(raw)) {
    return { code: 'timeout', status: 504, message: '模型响应超时，请稍后重试。', reason, recoverable: true }
  }
  if (/context.*(length|window|limit)|too many tokens/i.test(raw)) {
    return { code: 'context_overflow', status: 422, message: '对话内容过长，请精简后重试。', reason, recoverable: false }
  }
  if (/\b404\b|model.*not found/i.test(raw)) {
    return { code: 'model_not_found', status: 502, message: '找不到配置的模型，请管理员检查模型名称和地址。', reason, recoverable: false }
  }
  return { code: 'model_error', status: 502, message: '模型服务未能完成回复，请稍后重试。', reason, recoverable: false }
}

export function inspectCatalog(params?: CatalogModelsParams): CatalogModelsResult {
  const zaiList: CatalogBuiltinModel[] = Object.values(ZAI_MODELS).map(model => ({
    id: model.id,
    name: model.name,
    api: model.api,
    provider: model.provider,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.thinkingLevelMap && { thinkingLevelMap: { ...model.thinkingLevelMap } }),
    ...(model.compat && { compat: { ...model.compat } }),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  }))

  let validated: CatalogValidationItem[] | undefined
  if (params?.validate && Array.isArray(params.validate)) {
    validated = params.validate.map(item => validateCatalogEntry(item))
  }

  return {
    protocolVersion: PROTOCOL_VERSION,
    supportedApis: MODEL_APIS,
    reasoningLevels: REASONING_LEVELS,
    builtinProviders: {
      zai: zaiList,
    },
    ...(validated !== undefined && { validated }),
  }
}

function validateCatalogEntry(item: ModelConfig): CatalogValidationItem {
  if (!item || typeof item.id !== 'string' || !item.id.trim() || /[\s?#\\]/.test(item.id) || item.id.includes('://')) {
    return { id: String(item?.id ?? ''), valid: false, error: 'Invalid model id' }
  }
  const api: ModelApi = item.api ?? 'openai-completions'
  if (!MODEL_APIS.includes(api)) {
    return { id: item.id, valid: false, error: `Unsupported api: ${String(api)}` }
  }
  let baseUrl: string | undefined
  if (item.baseUrl) {
    try {
      baseUrl = normalizeEndpoint(api === 'anthropic-messages', item.baseUrl)
    } catch (error) {
      return { id: item.id, valid: false, error: error instanceof Error ? error.message : 'Invalid baseUrl' }
    }
  }
  const zai = api === 'openai-completions' ? findZaiModel(item.upstream ?? item.id) : undefined
  const thinkingLevelMap = zai && !item.levels && item.reasoning !== false && item.compat?.supportsReasoningEffort !== false
    ? { ...zai.thinkingLevelMap, ...item.thinkingLevelMap }
    : item.thinkingLevelMap
  const reasoningEnabled = item.reasoning ?? Boolean(zai && item.compat?.supportsReasoningEffort !== false)
  const levels = REASONING_LEVELS.filter(level => {
    if (item.levels && !item.levels.includes(level)) return false
    if (thinkingLevelMap?.[level] === null) return false
    if (level === 'off') return true
    if (!reasoningEnabled && !item.levels) return false
    if (!item.levels && (level === 'minimal' || level === 'xhigh' || level === 'max') && !thinkingLevelMap?.[level]) {
      return false
    }
    return !(api === 'openai-completions' && item.compat?.supportsReasoningEffort === false)
  })
  if (levels.length === 0) {
    return { id: item.id, valid: false, error: 'No supported reasoning levels remain' }
  }
  const defaultMaxTokens = levels.some(l => l !== 'off') ? DEFAULT_REASONING_MAX_TOKENS : DEFAULT_NON_REASONING_MAX_TOKENS
  return {
    id: item.id,
    valid: true,
    api,
    input: resolveInputModalities(item, zai?.input as readonly ModelInputModality[] | undefined),
    baseUrl,
    levels,
    contextWindow: item.contextWindow ?? zai?.contextWindow ?? 32_768,
    maxTokens: item.maxTokens ?? defaultMaxTokens,
    ...(thinkingLevelMap && { thinkingLevelMap }),
  }
}
