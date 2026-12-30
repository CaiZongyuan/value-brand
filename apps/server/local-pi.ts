import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadCatalog } from '../../packages/model-gateway/catalog.ts'

function checkEndpoint(value: string) {
  if (!URL.canParse(value)) throw new Error('自定义模型地址有误')
  const url = new URL(value)
  if (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('自定义模型须使用 HTTPS 或本机地址')
  }
}

/** Explicit local opt-in, before loading the model adapter. */
export function useLocalPi(home = join(homedir(), '.pi', 'agent'), env: NodeJS.ProcessEnv = process.env) {
  const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
  const { providers } = JSON.parse(readFileSync(join(home, 'models.json'), 'utf8'))
  const provider = providers?.[settings.defaultProvider]
  if (
    !provider?.baseUrl ||
    !settings.defaultModel ||
    !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(provider.api)
  ) {
    throw new Error('请在 Pi 中选择一个已配置的 OpenAI 兼容或 Anthropic 模型')
  }
  const direct = !['mock', 'new-api'].includes(env.MODEL_GATEWAY?.trim() ?? '')
  if (direct && (typeof provider.apiKey !== 'string' || !provider.apiKey || provider.apiKey.startsWith('!'))) {
    throw new Error('此 Pi 配置需要通过服务端环境变量提供模型密钥')
  }
  const models = provider.models?.length ? provider.models : [{ id: settings.defaultModel }]
  const catalog = models.map((model: Record<string, unknown>) => ({
    ...model, api: model.api ?? provider.api, compat: model.compat ?? provider.compat,
  })).filter((model: { api: string }) => ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(model.api))
  // GLM's separate thinking.type switch works even when the Pi effort map has no off value.
  for (const model of catalog) {
    if (model.api === 'openai-completions' && /(?:^|\/)glm-5\.3-flash$/i.test(model.id) &&
        model.thinkingLevelMap?.off === null && !model.levels) {
      model.thinkingLevelMap = { ...model.thinkingLevelMap, off: 'none' }
    }
  }
  const config = {
    MODEL_PROVIDER: provider.api === 'anthropic-messages' ? 'anthropic' : 'openai',
    MODEL_ID: settings.defaultModel,
    MODEL_CATALOG: JSON.stringify(catalog),
    ...(direct && { MODEL_BASE_URL: provider.baseUrl, MODEL_API_KEY: env[provider.apiKey] || provider.apiKey }),
  }
  // Project Pi's provider-specific config once. Never copy arbitrary headers or credentials from model entries.
  const loaded = loadCatalog({ ...env, ...config })
  if (direct) checkEndpoint(provider.baseUrl)
  for (const model of loaded.models) if (model.baseUrl) checkEndpoint(model.baseUrl)
  config.MODEL_CATALOG = JSON.stringify(loaded.models.map(model => ({
    ...model, baseUrl: model.baseUrl === provider.baseUrl ? undefined : model.baseUrl,
  })))
  Object.assign(env, config)
}
