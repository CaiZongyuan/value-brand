import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { UserError } from '../contracts/server.ts'

export interface Access {
  signal: AbortSignal
  check: () => void
}

const reserved = new BlockList()
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3ffe::/16', '3fff::/20',
]) {
  const [address, prefix] = subnet.split('/')
  reserved.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6')
}
reserved.addAddress('168.63.129.16') // Azure platform virtual IP
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')
const proxyRange = new BlockList()
proxyRange.addSubnet('198.18.0.0', 15)

function isPublic(address: string) {
  if (isIP(address) === 4) return !reserved.check(address)
  return isIP(address) === 6 && globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

const blocked = () => new UserError('仅支持公开网站的标准地址。', 403)

export function serverSecrets() {
  const { MODEL_API_KEY, MCP_TOKEN, BETTER_AUTH_SECRET, CENTRIFUGO_API_KEY, CENTRIFUGO_TOKEN_SECRET } = process.env
  return [MODEL_API_KEY, MCP_TOKEN, BETTER_AUTH_SECRET, CENTRIFUGO_API_KEY, CENTRIFUGO_TOKEN_SECRET,
    process.env.S3_ACCESS_KEY_ID, process.env.S3_SECRET_ACCESS_KEY]
}

// Only public keywords and parameters may leave the instance, including on retries and redirects.
export function checkPublicInput(input: string) {
  const decoded = new URLSearchParams('v=' + input.replaceAll('&', '%26')).get('v')!
  if (serverSecrets().some(secret => secret && (input.includes(secret) || decoded.includes(secret)))
    || /https?:\/\/[^\s/?#]+@/i.test(decoded) || /\bbearer\s+\S+/i.test(decoded)
    || /\b(?:access[_-]?token|authorization|api[_-]?key|password|token|signature|x-amz-signature|cookie)\s*[:=]\s*\S+/i.test(decoded)) {
    throw new UserError('请移除凭据或私密参数后再查询。', 403)
  }
}

export function publicUrl(input: string, base?: URL) {
  const url = URL.parse(input, base)
  if (!url || url.href.length > 4096 || !['http:', 'https:'].includes(url.protocol)
    || url.port || url.username || url.password) throw blocked()
  checkPublicInput(url.href)
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) {
    if (!isPublic(host)) throw blocked()
  } else if (!host.includes('.') || /\.(localhost|internal|local|lan|home|onion|test|invalid|arpa)$/.test(host)) {
    throw blocked()
  }
  url.hash = ''
  return url
}

async function resolvePublic(host: string, signal: AbortSignal, fixedSearch: boolean) {
  signal.throwIfAborted()
  const family = isIP(host)
  if (family) return { address: host, family }
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const addresses = await Promise.race([lookup(host, { all: true }), cancelled])
    if (!addresses.length) throw blocked()
    if (addresses.every(({ address, family }) => family === 4 && proxyRange.check(address))) {
      if (!fixedSearch) throw new UserError('DNS 返回代理保留地址，请更换公开来源或检查网络解析。', 403)
    } else if (addresses.some(({ address }) => !isPublic(address))) throw blocked()
    return addresses[0]
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

const maxResponse = 1024 * 1024
const tooLarge = () => new UserError('资料超过读取上限，请缩小查询范围。', 413)

// Pi limits the serialized tool result to 24,000 UTF-8 bytes, including JSON escaping.
export function textResult(source: string, text: string, limit: number) {
  const result = (end: number) => JSON.stringify({ source, text: text.slice(0, end), truncated: text.length > end })
  let end = Math.min(limit, text.length)
  while (end > 0 && Buffer.byteLength(result(end)) > 24000) end = Math.floor(end * 0.9)
  if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) end--
  return result(end)
}

type Post = { headers: Headers; body: string }

// The proxy exception is confined to these exact HTTPS GETs. Never connect to a URL from a Location header.
export async function requestSearch(provider: 'bing' | 'duckduckgo', query: string, access: Access) {
  checkPublicInput(query)
  const bing = provider === 'bing'
  const url = new URL(bing ? 'https://www.bing.com/search?format=rss' : 'https://html.duckduckgo.com/html/')
  url.searchParams.set('q', query)
  const response = await send(url, access, true)
  if (bing && [301, 302, 303, 307, 308].includes(response.status)) {
    const location = URL.parse(response.headers.get('location') ?? '')
    const regional = new URL(url)
    regional.hostname = 'cn.bing.com'
    if (location && location.origin === regional.origin && location.pathname === regional.pathname
      && !location.username && !location.password && location.searchParams.toString() === regional.searchParams.toString()) {
      return send(regional, access, true)
    }
  }
  return response
}

// Public pages use GET. Only the server-configured model and MCP adapters send JSON.
export async function requestPublic(target: URL, access: Access, post?: Post) {
  const url = publicUrl(target.href)
  if (post && url.protocol !== 'https:') throw blocked()
  return send(url, access, false, post)
}

async function send(url: URL, access: Access, fixedSearch: boolean, post?: Post) {
  access.check()
  const { address, family } = await resolvePublic(url.hostname.replace(/^\[|\]$/g, ''), access.signal, fixedSearch)
  access.check()
  access.signal.throwIfAborted()
  const request = url.protocol === 'https:' ? https.request : http.request
  const headers = new Headers(post?.headers)
  headers.set('accept-encoding', 'identity')
  headers.set('user-agent', 'ValueBrand/1.0')
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      method: post ? 'POST' : 'GET', headers: Object.fromEntries(headers), signal: access.signal,
      // Preserve Host and TLS verification, but never resolve the name again or reuse another socket.
      agent: false, family, rejectUnauthorized: true,
      lookup: (_host, _options, callback) => callback(null, address, family),
    }, resolve)
    req.on('error', reject)
    req.end(post?.body)
  })

  try {
    access.check()
    const status = response.statusCode ?? 500
    const headers = new Headers()
    for (const name of ['content-type', 'location', 'mcp-session-id']) {
      const value = response.headers[name]
      if (typeof value === 'string') headers.set(name, value)
    }
    if (status >= 300 || status === 204) return new Response(null, { status, headers })
    if (Number(response.headers['content-length']) > maxResponse) throw tooLarge()
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      throw new UserError('暂不支持此网站的压缩格式。')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > maxResponse) throw tooLarge()
      chunks.push(chunk)
    }
    access.check()
    return new Response(Buffer.concat(chunks), { status, headers })
  } finally {
    response.destroy()
  }
}
