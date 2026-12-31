import { contentText, createModels, createProvider, lazyStream, type Model, type Provider } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { UserError } from '../contracts/server.ts'
import { directKey } from '../model-gateway/catalog.ts'
import { pendingCharge } from '../model-gateway/meter.ts'
import { interruptible } from './context.ts'
import type { createModelAccess, Insight } from './insights.ts'
import { trackMockStream } from './model-recovery.ts'

type ModelRun = ReturnType<typeof createModelAccess> & {
  beginRound?: Insight['beginRound']
  widget?: 'develop' | 'ask'
}
type MockReply = () => { text: string; tokensPerSecond?: number }
const developmentLimit = 16384

function configuredProvider(mock: MockReply, run: ModelRun): Provider {
  const choice = run.check()
  const { mode, disableThinking } = run.catalog
  const apiKey = directKey(run.catalog, choice)
  if (mode === 'mock') {
    const { text, tokensPerSecond } = mock()
    const dev = fauxProvider({ provider: 'development', tokensPerSecond })
    dev.setResponses([fauxAssistantMessage(text)])
    return dev.provider
  }
  const { api, id } = choice
  const anthropic = api === 'anthropic-messages'
  const provider = anthropic ? 'anthropic' : 'openai'
  // The gateway URL and key are only resolved inside the reserved stream below.
  const baseUrl = choice.baseUrl ?? 'https://gateway.invalid'
  const host = new URL(baseUrl).hostname
  if (mode === 'direct' && !apiKey && (anthropic || host === 'api.openai.com')) {
    throw new UserError('尚未配置模型服务密钥，请联系管理员。', 503)
  }
  const thinking = choice.levels.some(level => level !== 'off')
  const upstream = choice.upstream ?? id
  const glm = api === 'openai-completions' && /(?:^|\/)glm[-_.0-9]/i.test(upstream)
  const useTemplate = api === 'openai-completions' && !glm && !thinking && (disableThinking === '1' || disableThinking === 'true' ||
    (!disableThinking && (/qwen/i.test(upstream) || ['localhost', '127.0.0.1', '[::1]'].includes(host))))
  const maxTokens = run.widget === 'develop' && choice.usesDefaultMaxTokens
    ? Math.max(choice.maxTokens, developmentLimit) : choice.maxTokens
  const model: Model<typeof api> = {
    id, name: choice.label, provider, baseUrl, api, reasoning: thinking || glm || useTemplate,
    input: ['text'], contextWindow: choice.contextWindow, maxTokens,
    thinkingLevelMap: thinking && choice.levels.includes('off')
      ? { off: 'none', ...choice.thinkingLevelMap } : choice.thinkingLevelMap,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: anthropic ? { supportsMessageThreads: false, forceAdaptiveThinking: choice.compat?.forceAdaptiveThinking }
      : api === 'openai-responses' ? { supportsStore: false } : {
        supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: thinking,
        maxTokensField: choice.compat?.maxTokensField ?? (host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'),
        ...(glm && { thinkingFormat: 'zai' }),
        ...(useTemplate && { thinkingFormat: 'chat-template', chatTemplateKwargs: { enable_thinking: false } }),
      },
  }
  const streams = {
    'anthropic-messages': anthropicMessagesApi,
    'openai-completions': openAICompletionsApi,
    'openai-responses': openAIResponsesApi,
  }
  return createProvider({
    id: provider, baseUrl, models: [model], api: streams[api](),
    auth: { apiKey: { name: provider, async resolve() {
      return { auth: { apiKey: apiKey || 'local' } }
    } } },
  })
}

export function createModel(mock: MockReply, run: ModelRun, authorize: () => void, refuse: (error: unknown) => void,
  beforeStream?: (id: number | bigint) => void) {
  const provider = configuredProvider(mock, run)
  const models = createModels()
  // Gate the actual provider stream. Pi's extension hooks alone are advisory.
  models.setProvider({
    ...provider,
    streamSimple(model, transcript, options) {
      let attempt: ReturnType<ModelRun['attempt']> | undefined
      let round: ReturnType<Insight['beginRound']> | undefined
      let status: number | undefined
      let credential: string | undefined
      let sent = false
      let finishMock: (() => void) | undefined
      return lazyStream(model, async () => {
        try {
          if (run.catalog.mode === 'new-api') {
            const pricing = run.preparePricing()
            await (options?.signal ? interruptible(pricing, options.signal) : pricing)
          }
          authorize()
          options?.signal?.throwIfAborted()
          const answerLimit = run.widget === 'develop' ? developmentLimit : 2048
          let outputLimit = Math.min(model.maxTokens, run.reasoning === 'off' ? answerLimit : 20480)
          if (run.widget === 'develop') {
            // Reserve the same answer room Pi will send, including its input safety margin.
            outputLimit = clampMaxTokensToContext(model, transcript, outputLimit)
            if (outputLimit <= 1) throw new UserError('轻应用内容超出模型上下文，请精简源码或切换模型。', 422)
          }
          attempt = run.attempt(transcript, outputLimit)
          const selected = run.check()
          credential = directKey(run.catalog, selected)
          let { baseUrl } = model
          let apiKey = credential || options?.apiKey
          if (run.catalog.mode === 'new-api') {
            // Pi resolves provider auth before streamSimple. Reading quota there races the previous settlement.
            const pending = run.credentials(attempt.funding)
            const credentials = await (options?.signal ? interruptible(pending, options.signal) : pending)
            authorize()
            options?.signal?.throwIfAborted()
            baseUrl = credentials.baseUrl
            apiKey = credentials.apiKey
            credential = apiKey
          }
          // A denied reservation or credential lookup never started a billable provider request.
          beforeStream?.(attempt.id)
          round = run.beginRound?.(transcript, attempt.id, apiKey)
          const attemptId = attempt.attemptId
          if (run.catalog.mode === 'mock') finishMock = trackMockStream(attemptId)
          return provider.streamSimple({ ...model, id: selected.upstream ?? model.id, baseUrl, maxTokens: attempt.maxTokens }, transcript, {
            ...options, apiKey, maxTokens: attempt.maxTokens, maxRetries: 0,
            headers: { ...options?.headers, 'X-Client-Request-Id': attemptId },
            async fetch(url, init) {
              authorize()
              options?.signal?.throwIfAborted()
              if (sent) throw pendingCharge()
              sent = true
              const response = await fetch(url, { ...init, redirect: 'error' })
              status = response.status
              return response
            },
            onProviderStreamEvent(event, selected) {
              round?.providerEvent(event)
              return options?.onProviderStreamEvent?.(event, selected)
            },
            onResponse(response, selected) {
              status = response.status
              return options?.onResponse?.(response, selected)
            },
          })
        } catch (error) {
          if (attempt) {
            if (sent) run.settle(attempt.id)
            else run.reject(attempt.id)
            attempt = undefined
          }
          refuse(error)
          throw error
        }
      }, {
        onEvent(event) {
          if (attempt && (event.type === 'done' || event.type === 'error')) {
            const message = event.type === 'done' ? event.message : event.error
            if (!sent && event.type === 'error') run.reject(attempt.id)
            else {
              // A broken stream can carry the initial input count without a final billing receipt.
              const usage = event.type === 'done' || message.usage.cost.totalFromProvider ? message.usage : undefined
              const state = run.settle(attempt.id, usage, status, event.type === 'done')
              if (state === 'unknown' && event.type === 'error' && !options?.signal?.aborted) {
                refuse(pendingCharge())
              }
            }
            if (run.widget && credential && event.type === 'done' && contentText(message.content).includes(credential)) {
              refuse(modelFailure('model_error', undefined))
            }
          }
          round?.stream(event)
        },
        onResult() { finishMock?.() },
      }, options?.signal)
    },
  })
  return { models, model: provider.getModels()[0] }
}

// Provider errors can include echoed prompts, credentials or internal URLs.
export function modelFailure(reason: string, detail: unknown) {
  const message = typeof detail === 'string' ? detail : ''
  if (reason === 'turn_limit') return new UserError('已达到工具轮次上限，请缩小问题范围后重试。', 422)
  if (/\b(401|403)\b|authentication|api key/i.test(message)) return new UserError('模型服务认证失败，请联系管理员。', 502)
  if (/\b429\b|rate limit/i.test(message)) return new UserError('模型服务繁忙，请稍后重试。', 503)
  if (/timeout|timed out/i.test(message)) return new UserError('模型响应超时，请稍后重试。', 504)
  if (/context.*(length|window|limit)|too many tokens/i.test(message)) return new UserError('对话内容过长，请精简后重试。', 422)
  if (/\b404\b|model.*not found/i.test(message)) return new UserError('找不到配置的模型，请管理员检查模型名称和地址。', 502)
  return new UserError('模型服务未能完成回复，请稍后重试。', 502)
}
