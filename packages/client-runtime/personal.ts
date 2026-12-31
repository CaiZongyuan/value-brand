import { personalChatInstruction } from '../light-apps/guidance.ts'
import { widgetLimits } from '../light-apps/widgets/types.ts'

export type PersonalConfig = {
  provider: 'openai' | 'anthropic'
  baseUrl: string
  model: string
}

export type PersonalTurn = { id: string; prompt: string; answer?: string }
export type PersonalSession = { config: PersonalConfig; secret: string; historyKey?: string; turns: PersonalTurn[] }
export type PersonalIssue = 'auth' | 'request' | 'limit' | 'network' | 'response' | 'timeout' | 'stopped'

function parseUrl(raw: string) {
  try {
    const url = new URL(raw)
    url.hostname = url.hostname.replace(/\.$/, '')
    return url
  } catch {
    return
  }
}

export function personalEndpoint(config: PersonalConfig, instances: string[], emulator = false) {
  const address = config.baseUrl.trim()
  const url = parseUrl(address)
  if (!url || /[?#\\]/.test(address) || url.username || url.password) return
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || (emulator && url.hostname === '10.0.2.2')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return
  if (instances.some(instance => parseUrl(instance)?.origin === url.origin)) return
  const suffix = config.provider === 'openai' ? '/chat/completions' : '/messages'
  const base = url.pathname.replace(/\/+$/, '') || '/v1'
  url.pathname = base.endsWith(suffix) ? base : base + suffix
  return url.href
}

export function loadPersonalConfig(scope: string): PersonalConfig | undefined {
  try {
    const { provider, baseUrl, model } = JSON.parse(localStorage.getItem(scope) || '{}')
    if ((provider === 'openai' || provider === 'anthropic') && typeof baseUrl === 'string' && typeof model === 'string') {
      return { provider, baseUrl, model }
    }
  } catch {
    return
  }
}

export async function personalHistoryKey(scope: string, config: PersonalConfig, secret: string) {
  // A shared device can have several provider accounts, including before sign-in.
  const identity = JSON.stringify([scope, config.provider, config.baseUrl, config.model, secret])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return scope + ':' + btoa(String.fromCharCode(...new Uint8Array(hash)))
}

export function loadPersonalTurns(key: string): PersonalTurn[] {
  const turns = JSON.parse(localStorage.getItem(key) || '[]')
  if (!Array.isArray(turns)) throw new Error('Invalid personal history')
  return turns.filter(turn => turn && typeof turn.id === 'string' && typeof turn.prompt === 'string' &&
    (turn.answer === undefined || typeof turn.answer === 'string'))
}

export function deletePersonalData(scope: string) {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i)
    if (key?.startsWith(scope + ':')) localStorage.removeItem(key)
  }
  localStorage.removeItem(scope)
}

// Both provider SSE and instance NDJSON can split a line or a UTF-8 character across chunks.
export async function* modelLines(response: Response, signal: AbortSignal) {
  if (!response.body) return
  const reader = response.body.pipeThrough(new TextDecoderStream(), { signal }).getReader()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      const lines = (buffer + (value ?? '')).split(/\r?\n/)
      buffer = done ? '' : lines.pop()!
      for (const line of lines) {
        signal.throwIfAborted()
        if (line) yield line
      }
      if (done) return
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

const truncated = { issue: 'response', truncated: true } as const

async function readReply(response: Response, signal: AbortSignal, onText: ((text: string) => void) | undefined,
  widget: boolean, onProgress?: (characters: number) => void) {
  const encoder = new TextEncoder()
  let bytes = 0
  let characters = 0
  function accept(part: string) {
    bytes += encoder.encode(part).length
    if (bytes > widgetLimits.html) return false
    if (onProgress && part) {
      characters += [...part].length
      onProgress(characters)
    }
    return true
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = await response.json()
    signal.throwIfAborted()
    if (widget && (data.choices?.[0]?.finish_reason === 'length' || data.stop_reason === 'max_tokens')) return truncated
    const text = data.choices ? data.choices[0]?.message?.content : data.content
      ?.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join('')
    if (widget && typeof text === 'string' && !accept(text)) return truncated
    return text
  }
  let text = ''
  for await (const line of modelLines(response, signal)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    if (payload === '[DONE]') return text
    const event = JSON.parse(payload)
    if (event.error) return
    if (event.type === 'message_stop') return text
    if (widget && (event.choices?.[0]?.finish_reason === 'length' || event.delta?.stop_reason === 'max_tokens')) return truncated
    const part = event.choices?.[0]?.delta?.content ?? event.delta?.text
    if (typeof part === 'string') {
      if (widget && !accept(part)) return truncated
      text += part
      onText?.(text)
    }
  }
}

export async function personalReply(
  config: PersonalConfig,
  secret: string,
  turns: PersonalTurn[],
  signal: AbortSignal,
  onText: ((text: string) => void) | undefined,
  mode: 'chat' | 'widget' | 'ask' = 'chat',
  onProgress?: (characters: number) => void,
): Promise<{ answer: string } | { issue: PersonalIssue; truncated?: boolean }> {
  const messages = turns.flatMap(({ prompt, answer }, index) => {
    const user = { role: 'user', content: prompt }
    if (answer) return [user, { role: 'assistant', content: answer }]
    return index === turns.length - 1 ? [user] : []
  })
  const anthropic = config.provider === 'anthropic'
  const instruction = mode === 'chat' ? personalChatInstruction(turns.at(-1)?.prompt ?? '') : undefined
  if (instruction && !anthropic) messages.unshift({ role: 'system', content: instruction })
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (anthropic) {
    headers.set('x-api-key', secret)
    headers.set('anthropic-version', '2023-06-01')
    headers.set('anthropic-dangerous-direct-browser-access', 'true')
  } else headers.set('Authorization', 'Bearer ' + secret)
  const timeout = AbortSignal.timeout(120_000)
  const requestSignal = AbortSignal.any([timeout, signal])
  let response: Response | undefined
  try {
    const limitField = !anthropic && new URL(config.baseUrl).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'
    response = await fetch(config.baseUrl, {
      method: 'POST',
      headers,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal,
      body: JSON.stringify({
        model: config.model, messages, stream: true,
        system: anthropic ? instruction : undefined,
        [limitField]: mode === 'widget' ? 8192 : anthropic ? 4096 : undefined,
      }),
    })
    if (!response.ok) {
      if ([401, 403].includes(response.status)) return { issue: 'auth' }
      if (response.status === 429) return { issue: 'limit' }
      return { issue: response.status < 500 ? 'request' : 'network' }
    }
    const answer = await readReply(response, requestSignal, onText && (text => onText(text.replaceAll(secret, '•••'))),
      mode !== 'chat', onProgress)
    requestSignal.throwIfAborted()
    if (answer === truncated) return truncated
    if (typeof answer !== 'string' || !answer.trim()) return { issue: 'response' }
    return { answer: answer.replaceAll(secret, '•••') }
  } catch {
    if (signal.aborted) return { issue: 'stopped' }
    if (timeout.aborted) return { issue: 'timeout' }
    return { issue: response ? 'response' : 'network' }
  }
}
