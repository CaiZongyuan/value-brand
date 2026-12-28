import { UserError } from '../contracts/server.ts'
import { publicUrl, requestPublic, type Access } from './network.ts'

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
  return JSON.stringify({ source: pageData.url, text: text.slice(0, 12000), truncated: text.length > 12000 })
}

function rssField(item: string, name: string) {
  const start = item.indexOf(`<${name}>`)
  const end = item.indexOf(`</${name}>`)
  if (start === -1 || end < start) return ''
  return decode(item.slice(start + name.length + 2, end).replace(/^<!\[CDATA\[|\]\]>$/g, '').trim())
}

export async function searchWeb(query: string, access: Access) {
  const endpoint = new URL('https://www.bing.com/search')
  endpoint.searchParams.set('format', 'rss')
  endpoint.searchParams.set('q', query)
  const { text } = await page(endpoint, access)
  if (!text.includes('<rss')) throw new UserError('搜索服务未返回可用资料，请稍后重试或提供网址。')
  const results = []
  for (const item of text.split('<item>', 21).slice(1)) {
    const title = plainText(rssField(item, 'title')).slice(0, 180)
    const snippet = plainText(rssField(item, 'description')).slice(0, 500)
    try {
      const url = publicUrl(rssField(item, 'link')).href
      if (title) results.push({ title, url, snippet })
    } catch {
      // A malformed or non-public result must not invalidate the other sources.
    }
    if (results.length === 5) break
  }
  return JSON.stringify({ source: 'Bing', results })
}
