import { UserError } from '../contracts/server.ts'
import { checkPublicInput, publicUrl, requestPublic, requestSearch, textResult, type Access } from './network.ts'

async function page(target: URL, access: Access) {
  let url = target
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await requestPublic(url, access)
    const location = response.headers.get('location')
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      url = publicUrl(location, url)
      continue
    }
    if (!response.ok) throw new UserError(`网站返回 ${response.status}，请稍后再试或更换来源。`)
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (!mime || !['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown',
      'application/json', 'text/xml', 'application/xml', 'application/rss+xml'].includes(mime)) {
      throw new UserError('仅可读取网页和公开文本资料。')
    }
    return { url: url.href, mime, text: await response.text() }
  }
  throw new UserError('网页跳转过多，请提供最终地址。')
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decode(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (_, entity: string) => {
    if (entity[0] !== '#') return entities[entity.toLowerCase()]
    const code = Number(entity.slice(1).replace(/^x/i, '0x'))
    return code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

function plainText(html: string) {
  let hidden = ''
  const text: string[] = []
  for (const part of html.split(/(<[^<>]*>)/)) {
    const tag = /^<(\/?[\w-]+)/.exec(part)?.[1].toLowerCase()
    if (hidden) {
      if (tag === '/' + hidden) hidden = ''
    } else if (tag && ['head', 'style', 'script', 'noscript', 'svg', 'template'].includes(tag)) {
      hidden = tag
    } else if (part[0] !== '<') {
      text.push(part)
    }
  }
  return decode(text.join(' ')).replace(/\s+/g, ' ').trim()
}

export async function readWebpage(url: string, access: Access) {
  const pageData = await page(publicUrl(url), access)
  const text = pageData.mime.includes('html') ? plainText(pageData.text) : pageData.text
  if (!text.trim()) throw new UserError('网页没有可读取的正文，请更换公开来源。', 502)
  return textResult(pageData.url, text, 12000)
}

function rssField(item: string, name: string) {
  const start = item.indexOf(`<${name}>`)
  const end = item.indexOf(`</${name}>`)
  if (start === -1 || end < start) return ''
  return decode(item.slice(start + name.length + 2, end).replace(/^<!\[CDATA\[|\]\]>$/g, '').trim())
}

const sources = { bing: 'Bing', duckduckgo: 'DuckDuckGo' }
type Provider = keyof typeof sources
type Result = { title: string; url: string; snippet: string }

export function searchProviders() {
  const configured = process.env.WEB_SEARCH_PROVIDERS ?? 'bing,duckduckgo'
  const names = configured.split(',').map(value => value.trim().toLowerCase())
  return [...new Set(names)].filter((name): name is Provider => Object.hasOwn(sources, name))
}

function bingResults(text: string): Result[] {
  if (!text.includes('<rss')) return []
  return text.split('<item>', 21).slice(1).map(item => ({
    title: rssField(item, 'title'), url: rssField(item, 'link'), snippet: rssField(item, 'description'),
  }))
}

function duckResults(text: string) {
  const results = new Map<string, Result>()
  for (const anchor of text.split(/<a\s/i, 200).slice(1)) {
    const end = anchor.indexOf('>')
    const close = anchor.indexOf('</a>')
    if (end < 0 || close < end) continue
    const attributes = anchor.slice(0, end)
    const kind = /\bclass=["']result__(a|snippet)["']/i.exec(attributes)?.[1]
    const href = /\bhref=["']([^"']+)["']/i.exec(attributes)?.[1]
    if (!kind || !href || !/^(?:https?:)?\/\//i.test(href)) continue
    const link = URL.parse(decode(href), 'https://duckduckgo.com')
    if (!link) continue
    const url = link.hostname === 'duckduckgo.com' && link.pathname === '/l/'
      ? link.searchParams.get('uddg') : link.href
    if (!url) continue
    const content = anchor.slice(end + 1, close)
    if (kind === 'a') results.set(url, { title: content, url, snippet: '' })
    const result = results.get(url)
    if (result && kind === 'snippet') result.snippet = content
  }
  return [...results.values()]
}

function publicResults(items: Result[]) {
  const results: Result[] = []
  for (const item of items) {
    try {
      const url = publicUrl(item.url).href
      const title = plainText(item.title).slice(0, 180)
      if (!title || results.some(result => result.url === url)) continue
      const snippet = plainText(item.snippet).slice(0, 500)
      const result = { title, url, snippet }
      if (Buffer.byteLength(JSON.stringify([...results, result])) <= 23000) results.push(result)
    } catch {
      // One malformed or non-public link must not invalidate other sources.
    }
    if (results.length === 5) break
  }
  return results
}

export async function searchWeb(query: string, access: Access) {
  checkPublicInput(query)
  const failures: string[] = []
  for (const provider of searchProviders()) {
    access.check()
    const source = sources[provider]
    const timeout = AbortSignal.timeout(5000)
    const signal = AbortSignal.any([access.signal, timeout])
    try {
      const response = await requestSearch(provider, query, { signal, check: access.check })
      if (response.status !== 200) {
        failures.push(`${source} HTTP ${response.status}`)
        continue
      }
      const text = await response.text()
      access.check()
      const results = publicResults(provider === 'bing' ? bingResults(text) : duckResults(text))
      if (results.length) return JSON.stringify({ source, results, failures: failures.length ? failures : undefined })
      failures.push(`${source} 无可核对的结果`)
    } catch (error) {
      access.check()
      const reason = error instanceof UserError ? error.message : '连接失败'
      failures.push(`${source} ${timeout.aborted ? '超时' : reason}`)
    }
  }
  if (!failures.length) throw new UserError('未启用搜索来源，请联系管理员。', 503)
  throw new UserError(`搜索失败（${failures.join('，')}）。请更换关键词、稍后重试或提供公开网址。`, 502)
}
