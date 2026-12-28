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

function isPublic(address: string) {
  if (isIP(address) === 4) return !reserved.check(address)
  return isIP(address) === 6 && globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

const blocked = () => new UserError('仅支持公开网站的标准地址。', 403)

export function publicUrl(input: string, base?: URL) {
  const url = URL.parse(input, base)
  if (!url || url.href.length > 4096 || !['http:', 'https:'].includes(url.protocol)
    || url.port || url.username || url.password) throw blocked()
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) {
    if (!isPublic(host)) throw blocked()
  } else if (!host.includes('.') || /\.(localhost|internal|local|lan|home|onion|test|invalid|arpa)$/.test(host)) {
    throw blocked()
  }
  url.hash = ''
  return url
}

async function resolvePublic(host: string, signal: AbortSignal) {
  const family = isIP(host)
  if (family) return { address: host, family }
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const addresses = await Promise.race([lookup(host, { all: true }), cancelled])
    if (!addresses.length || addresses.some(({ address }) => !isPublic(address))) throw blocked()
    return addresses[0]
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

const maxResponse = 1024 * 1024
const tooLarge = () => new UserError('资料超过读取上限，请缩小查询范围。', 413)

// Public pages use GET. Only the server-configured model and MCP adapters send JSON.
export async function requestPublic(target: URL, access: Access, post?: { headers: Headers; body: string }) {
  const url = publicUrl(target.href)
  if (post && url.protocol !== 'https:') throw blocked()
  access.check()
  const { address, family } = await resolvePublic(url.hostname.replace(/^\[|\]$/g, ''), access.signal)
  access.check()
  const request = url.protocol === 'https:' ? https.request : http.request
  const headers = new Headers(post?.headers)
  headers.set('accept-encoding', 'identity')
  headers.set('user-agent', 'ValueBrand/1.0')
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      method: post ? 'POST' : 'GET', headers: Object.fromEntries(headers), signal: access.signal,
      // Preserve Host and TLS verification, but never resolve the name again or reuse another socket.
      agent: false, family,
      lookup: (_host, _options, callback) => callback(null, address, family),
    }, resolve)
    req.on('error', reject)
    req.end(post?.body)
  })

  try {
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
