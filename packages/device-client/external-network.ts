import { t } from '../ui/i18n.ts'

const encoder = new TextEncoder()
export const byteLength = (text: string) => encoder.encode(text).length
export const resultLimit = 12 * 1024
const responseLimit = 1024 * 1024

export class ExternalError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export function connectionError() {
  return new ExternalError(t('无法直连外部服务。请检查网络和跨域设置，或换用已授权的桌面安装版。',
    'Cannot reach the service directly. Check the network and CORS settings or use an authorized desktop app.'), 502)
}

const privateKey = /(?:^|[_-])(?:constructor|prototype|__proto__|auth|authorization|password|passwd|(?:access|refresh|id)?[_-]?token|api[_-]?key|key|cookie|session(?:[_-]?id)?|secret|client[_-]?secret|signature|sig|lease)$/i
export function publicKey(key: string) {
  return /^[a-zA-Z][\w-]{0,39}$/.test(key) && !privateKey.test(key)
}

function sensitive(input: string, secret?: string) {
  return /[\p{Cc}\p{Cf}]/u.test(input) || !!secret && input.includes(secret)
    || /https?:\/\/[^\s/?#]*@|\bbearer\s+\S+|\bbasic\s+[\w+/]{12,}|\b(?:sk-|ghp_|github_pat_)[\w-]{10,}/i.test(input)
    || [...input.matchAll(/(?:^|[^\w-])([\w-]+)["']?\s*[:=]/g)].some(match => privateKey.test(match[1]))
}

export function publicText(input: string, secret?: string) {
  let value = input
  for (let i = 0; i < 4; i++) {
    if (sensitive(value, secret)) return false
    const decoded = new URLSearchParams('v=' + value.replaceAll('&', '%26')).get('v')!
    if (decoded === value) return true
    value = decoded
  }
  return false
}

// URL normalizes integer, hexadecimal and abbreviated IPv4 literals before this check.
function publicHost(host: string) {
  if (host.startsWith('[')) {
    const [first, second] = host.slice(1, -1).split(':')
    if (!/^[23][0-9a-f]{3}$/.test(first) || ['2002', '3ffe'].includes(first)) return false
    const block = parseInt(second || '0', 16)
    if (first === '2001') return block >= 0x200 && block !== 0xdb8
    return first !== '3fff' || block >= 0x1000
  }
  if (/^[\d.]+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127 || a >= 224 || host === '168.63.129.16') return false
    if (a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31) return false
    if (a === 192) return b !== 168 && !['0.0', '0.2', '31.196', '52.193', '88.99', '175.48'].includes([b, c].join('.'))
    if (a === 198) return b !== 18 && b !== 19 && !(b === 51 && c === 100)
    return !(a === 203 && b === 0 && c === 113)
  }
  const labels = host.split('.')
  return host.length <= 253 && labels.length > 1 && labels.every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))
    && !/(?:^|\.)(?:localhost|internal|intranet|localdomain|local|lan|home|corp|onion|test|invalid|arpa|example|nip\.io|sslip\.io|localtest\.me|lvh\.me)$/.test(host)
}

export function publicUrl(input: string, secret?: string): string | undefined {
  if (input.length > 4096 || !/^https:\/\/[^/]/i.test(input) || /[\s\\#]/u.test(input) || !publicText(input, secret)) return
  try {
    const url = new URL(input)
    if (url.port || url.username || url.password || url.href.length > 4096 || !publicHost(url.hostname)) return
    if (publicText(url.href, secret)) return url.href
  } catch {
    return
  }
}

export function textResult(source: string, text: string) {
  const result = (end: number) => JSON.stringify({ source, text: text.slice(0, end), truncated: end < text.length })
  let end = Math.min(text.length, 12000)
  while (byteLength(result(end)) > resultLimit) end = Math.floor(end * 0.9)
  if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) end--
  return result(end)
}

type Request = { url: string; method: 'POST' | 'GET'; body?: string; headers?: Record<string, string> }
type Reply = { status: number; headers: Record<string, string>; body: string }

function tooLarge() {
  return new ExternalError(t('响应超过 1 MiB，请缩小查询范围。', 'Response exceeds 1 MiB. Narrow the query.'), 413)
}

async function browserRequest(input: Request, signal: AbortSignal): Promise<Reply> {
  const { url, ...init } = input
  const response = await fetch(url, {
    ...init, signal, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
  })
  const { headers, status } = response
  const reader = response.body?.getReader()
  const cancel = () => { void reader?.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let size = 0
  let body = ''
  try {
    signal.throwIfAborted()
    if (response.redirected || (response.url && response.url !== url)) throw connectionError()
    if (Number(headers.get('content-length')) > responseLimit) throw tooLarge()
    while (reader && response.ok) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > responseLimit) throw tooLarge()
      body += decoder.decode(chunk.value, { stream: true })
    }
    return { status, headers: Object.fromEntries(headers), body: body + decoder.decode() }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

async function send(input: Request, signal: AbortSignal): Promise<Reply> {
  if (!globalThis.window && typeof self === 'undefined') throw connectionError()
  if (!globalThis.window?.vivianDevice && !globalThis.window?.valueBrand) return browserRequest(input, signal)
  const desktop = await import('../../apps/desktop/device-client.ts')
  signal.throwIfAborted()
  if (!('deviceFetch' in desktop) || typeof desktop.deviceFetch !== 'function') throw connectionError()
  return desktop.deviceFetch(input, signal)
}

export async function request(input: Request, signal: AbortSignal) {
  signal.throwIfAborted()
  if (publicUrl(input.url) !== input.url) throw new ExternalError(t('请输入公开 HTTPS 网址。', 'Enter a public HTTPS URL.'))
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const { status, headers, body } = await Promise.race([send(input, signal), cancelled])
    signal.throwIfAborted()
    if (status === 401 || status === 403) throw new ExternalError(t('外部服务拒绝访问，请检查授权。', 'Access denied. Check authorization.'), status)
    if (status === 429) throw new ExternalError(t('已达调用上限，请稍后重试。', 'Request limit reached. Try again later.'), status)
    if (status < 200 || status >= 300) throw new ExternalError(t('请使用能直接访问的地址。', 'Use an address that is directly accessible.'), 502)
    if (byteLength(body) > responseLimit) throw tooLarge()
    const fields = new Headers(headers)
    const mime = fields.get('content-type')?.split(';')[0].trim().toLowerCase() || ''
    return { status, mime, body, session: fields.get('mcp-session-id') }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ExternalError) throw error
    throw connectionError()
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
