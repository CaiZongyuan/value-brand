import { createModels, createProvider, type Model, type Provider } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { UserError } from '../contracts/server.ts'

function endpoint(provider: string, configured: string | undefined) {
  const base = configured || (provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')
  if (!URL.canParse(base)) throw new UserError('模型服务地址配置有误，请联系管理员。', 503)
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new UserError('模型服务地址配置有误，请联系管理员。', 503)
  }
  if (provider === 'openai' && url.pathname === '/') url.pathname = '/v1'
  const baseUrl = url.href.replace(/\/+$/, '')
  return provider === 'anthropic' ? baseUrl.replace(/\/v1$/, '') : baseUrl
}

function configuredProvider(input: string): Provider {
  const id = process.env.MODEL_PROVIDER?.trim() || 'openai'
  const modelId = process.env.MODEL_ID?.trim()
  if (id === 'development' && !modelId) {
    const dev = fauxProvider({ provider: 'development', tokensPerSecond: 60 })
    dev.setResponses([fauxAssistantMessage('【开发模式 · 回显】' + input.slice(0, 500))])
    return dev.provider
  }
  if (id !== 'openai' && id !== 'anthropic') {
    throw new UserError('模型供应商配置有误，请联系管理员。', 503)
  }
  if (!modelId) throw new UserError('尚未配置助手模型，请管理员设置 MODEL_ID。', 503)
  const baseUrl = endpoint(id, process.env.MODEL_BASE_URL?.trim())
  const key = process.env.MODEL_API_KEY?.trim()
  const host = new URL(baseUrl).hostname
  if (!key && (id === 'anthropic' || host === 'api.openai.com')) {
    throw new UserError('尚未配置模型服务密钥，请联系管理员。', 503)
  }

  // Register the actual server alias verbatim. Local GGUF names need not exist in Pi's catalog.
  const anthropic = id === 'anthropic'
  const disableThinking = process.env.MODEL_DISABLE_THINKING
  const glm = !anthropic && /glm[-_.0-9]/i.test(modelId)
  const useTemplate = !anthropic && !glm && (disableThinking === '1' || disableThinking === 'true' ||
    (!disableThinking && (/qwen/i.test(modelId) || ['localhost', '127.0.0.1', '[::1]'].includes(host))))
  const model: Model<'openai-completions' | 'anthropic-messages'> = {
    id: modelId, name: modelId, provider: id, baseUrl,
    api: anthropic ? 'anthropic-messages' : 'openai-completions',
    reasoning: glm || useTemplate, input: ['text'], contextWindow: 32_768, maxTokens: 2048,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: anthropic ? { supportsMessageThreads: false } : {
      supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false,
      maxTokensField: host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens',
      ...(glm && { thinkingFormat: 'zai' }),
      ...(useTemplate && { thinkingFormat: 'chat-template', chatTemplateKwargs: { enable_thinking: false } }),
    },
  }
  return createProvider({
    id, baseUrl, models: [model],
    auth: { apiKey: { name: id, resolve: async () => ({ auth: { apiKey: key || 'local' } }) } },
    api: anthropic ? anthropicMessagesApi() : openAICompletionsApi(),
  })
}

export function createModel(input: string, authorize: () => void) {
  const provider = configuredProvider(input)
  const models = createModels()
  // Exceptions from generation hooks are advisory. Gate the provider itself on every attempt.
  models.setProvider({
    ...provider,
    streamSimple(model, transcript, options) {
      authorize()
      return provider.streamSimple(model, transcript, options)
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
