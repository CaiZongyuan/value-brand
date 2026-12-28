import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Explicit local opt-in, before loading the model adapter. */
export function useLocalPi() {
  const home = join(homedir(), '.pi', 'agent')
  const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
  const { providers } = JSON.parse(readFileSync(join(home, 'models.json'), 'utf8'))
  const provider = providers?.[settings.defaultProvider]
  if (
    !provider?.baseUrl ||
    !settings.defaultModel ||
    !['openai-completions', 'anthropic-messages'].includes(provider.api)
  ) {
    throw new Error('请在 Pi 中选择一个已配置的 OpenAI 兼容或 Anthropic 模型')
  }
  const endpoint = new URL(provider.baseUrl)
  if (
    endpoint.protocol !== 'https:' &&
    !(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
  ) {
    throw new Error('自定义模型须使用 HTTPS 或本机地址')
  }
  if (typeof provider.apiKey !== 'string' || !provider.apiKey || provider.apiKey.startsWith('!')) {
    throw new Error('此 Pi 配置需要通过服务端环境变量提供模型密钥')
  }
  process.env.MODEL_BASE_URL = provider.baseUrl
  process.env.MODEL_PROVIDER = provider.api === 'anthropic-messages' ? 'anthropic' : 'openai'
  process.env.MODEL_ID = settings.defaultModel
  process.env.MODEL_API_KEY = process.env[provider.apiKey] || provider.apiKey
}
