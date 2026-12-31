const dns = require('node:dns/promises')
const https = require('node:https')
const { BlockList, isIP } = require('node:net')
const { mcpRequest, ToolError } = require('./device-mcp.cjs')

const maxBytes = 1024 * 1024
const maxConcurrent = 4
const timeoutMs = 10_000
const blocked = () => new ToolError('仅支持公开网站的标准 HTTPS 地址')
const invalid = () => new ToolError('外部请求格式无效')
const privateInput = () => new ToolError('请移除凭据或私密参数后再查询')
const tooLarge = () => new ToolError('资料超过 1 MiB 读取上限')

// Match the public ranges in packages/files/network.ts. The desktop ships standalone CJS helpers.
const reserved = new BlockList()
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3ffe::/16', '3fff::/20',
]) {
  const [address, prefix] = range.split('/')
  reserved.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6')
}
reserved.addAddress('168.63.129.16')
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')
const synthetic = new BlockList()
synthetic.addSubnet('198.18.0.0', 15)
synthetic.addSubnet('2001:2::', 48, 'ipv6')

function isPublic(address) {
  if (isIP(address) === 4) return !reserved.check(address)
  return isIP(address) === 6 && globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

function publicURL(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^https:\/\//i.test(raw) || /[\x00-\x1f\\]/.test(raw)) throw blocked()
  const url = URL.parse(raw)
  if (!url || url.href.length > 4096 || url.port || url.username || url.password) throw blocked()
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) {
    if (!isPublic(host)) throw blocked()
  } else if (!host.includes('.') || /\.(localhost|internal|local|lan|home|onion|test|invalid|arpa)$/.test(host)) {
    throw blocked()
  }
  url.hash = ''
  return url
}

function fixedSearch(url) {
  const query = url.searchParams
  if (!query.get('q')) return false
  if (url.hostname === 'html.duckduckgo.com') return url.pathname === '/html/' && query.size === 1
  return ['www.bing.com', 'cn.bing.com'].includes(url.hostname) && url.pathname === '/search'
    && query.size === 2 && query.get('format') === 'rss'
}

async function resolveAddress(url, method, signal) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return host
  let addresses = (await dns.lookup(host, { all: true })).map(entry => entry.address)
  signal.throwIfAborted()
  // A DNS proxy may return only synthetic addresses. Resolve fixed search provider names over TLS
  // in that case. The resolver sees only the provider hostname, never the search query.
  if (method === 'GET' && fixedSearch(url) && addresses.length &&
      addresses.every(ip => synthetic.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6'))) {
    // Resolve the regional Bing endpoint in its own region to avoid a redirect back to www.
    const [name, address] = host === 'cn.bing.com' ? ['dns.alidns.com', '223.5.5.5'] : ['doh.pub', '1.12.12.12']
    const resolver = new URL('https://' + name + '/resolve?type=A&name=' + host)
    const reply = await send(resolver, address, { accept: 'application/dns-json' }, undefined, signal)
    if (reply.status !== 200) throw blocked()
    const records = JSON.parse(reply.body)
    if (records.Status !== 0 || !Array.isArray(records.Answer)) throw blocked()
    addresses = records.Answer.filter(record => record.type === 1).map(record => record.data)
  }
  if (!addresses.length || !addresses.every(isPublic)) throw blocked()
  return addresses[0]
}

function requestHeaders(input, post, containsInstanceToken) {
  const headers = {}
  if (input === undefined) return headers
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase()
    if (Object.hasOwn(headers, name) || typeof value !== 'string' || value.length > 4096 || /[^\x20-\x7e]/.test(value)) throw invalid()
    if (containsInstanceToken(value)) throw privateInput()
    if (name === 'accept') {
      if (!/^[\w*.+/-]+(?:, *[\w*.+/-]+)*$/.test(value)) throw invalid()
    } else if (!post) throw privateInput()
    else if (name === 'authorization') {
      if (!/^Bearer [\w.+~/-]+=*$/.test(value)) throw privateInput()
    } else if (name === 'content-type') {
      if (!/^application\/json(?:; *charset=utf-8)?$/i.test(value)) throw invalid()
    } else if (name === 'mcp-protocol-version') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid()
    } else if (name !== 'mcp-session-id' || !/^[!-~]{1,1024}$/.test(value)) throw privateInput()
    headers[name] = value
  }
  return headers
}

async function send(url, address, headers, body, signal) {
  signal.throwIfAborted()
  const family = isIP(address)
  const response = await new Promise((resolve, reject) => {
    // Preserve Host and TLS verification. Never resolve again, reuse sockets or attach Chromium cookies.
    const request = https.request(url, {
      method: body === undefined ? 'GET' : 'POST', signal, agent: false, family, rejectUnauthorized: true,
      lookup: (_host, _options, callback) => callback(null, address, family),
      headers: { ...headers, 'accept-encoding': 'identity', 'user-agent': 'ValueBrand/1.0' },
    }, resolve)
    request.on('error', reject)
    request.end(body)
  })
  try {
    const status = response.statusCode
    const result = { status, headers: {}, body: '' }
    for (const name of ['content-type', 'location', 'mcp-session-id']) {
      const value = response.headers[name]
      if (typeof value === 'string') result.headers[name] = value
    }
    if (status >= 300 || status === 204 || status === 205) return result
    if (Number(response.headers['content-length']) > maxBytes) throw tooLarge()
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      throw new ToolError('暂不支持此网站的压缩格式')
    }
    let size = 0
    const chunks = []
    for await (const chunk of response) {
      size += chunk.length
      if (size > maxBytes) throw tooLarge()
      chunks.push(chunk)
    }
    result.body = Buffer.concat(chunks).toString('utf8')
    return result
  } finally {
    response.destroy()
  }
}

function createNetwork(containsInstanceToken = () => false) {
  const pending = new Map()
  const discoveries = new Map()

  function checkPublic(text) {
    const decoded = new URLSearchParams('v=' + text.replaceAll('&', '%26')).get('v')
    if (containsInstanceToken(text) || containsInstanceToken(decoded) || /\bbearer\s+\S+|https?:\/\/[^\s/?#]+@/i.test(decoded)
      || /\b(?:access[_-]?token|authorization|api[_-]?key|password|token|signature|x-amz-signature|cookie|secret|lease)["']?\s*[:=]/i.test(decoded)) {
      throw privateInput()
    }
  }

  async function execute(input, signal) {
    if (!input || !['GET', 'POST'].includes(input.method)) throw invalid()
    const post = input.method === 'POST'
    const url = publicURL(input.url)
    checkPublic(url.href)
    const headers = requestHeaders(input.headers, post, containsInstanceToken)
    if (!post && input.body !== undefined) throw invalid()
    if (post && /[?#]/.test(input.url)) throw blocked()
    const rpc = post ? mcpRequest(url, headers, input.body, discoveries, checkPublic, publicURL) : undefined
    const address = await resolveAddress(url, input.method, signal)
    const result = await send(url, address, headers, rpc?.body, signal)
    signal.throwIfAborted()
    rpc?.receive(result)
    return result
  }

  async function fetch(key, input) {
    if (typeof key !== 'string' || !key || key.length > 64 || pending.has(key)) throw invalid()
    if (pending.size >= maxConcurrent) throw new Error('外部查询过多，请稍后重试')
    const controller = new AbortController()
    const { signal } = controller
    pending.set(key, controller)
    const timer = setTimeout(() => controller.abort(new Error('外部查询超时')), timeoutMs)
    // DNS lookups are not abortable. Release the slot immediately and fence the late answer.
    const cancelled = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    try {
      return await Promise.race([execute(input, signal), cancelled])
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ToolError) throw error
      throw new Error('外部查询连接或协议失败')
    } finally {
      clearTimeout(timer)
      pending.delete(key)
    }
  }
  return {
    fetch,
    cancel: key => pending.get(key)?.abort(),
    clear() {
      discoveries.clear()
      for (const controller of pending.values()) controller.abort()
    },
  }
}

module.exports = { createNetwork }
