import { parse, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { t } from '../ui/i18n.ts'
import { byteLength, connectionError, ExternalError, publicUrl, request, resultLimit, textResult } from './external-network.ts'

type Node = DefaultTreeAdapterTypes.Node
type Result = { title: string; url: string; snippet: string }
const ignored = new Set(['head', 'script', 'style', 'template', 'noscript', 'svg'])
const readable = new Set(['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown', 'application/json',
  'text/xml', 'application/xml', 'application/rss+xml'])

// An inert tree avoids loading subresources embedded in remote HTML.
function* content(root: Node) {
  const nodes = [root]
  while (nodes.length) {
    const node = nodes.pop()!
    if (ignored.has(node.nodeName)) continue
    yield node
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i])
    }
  }
}

function textOf(root: Node) {
  const text: string[] = []
  for (const node of content(root)) if ('value' in node) text.push(node.value)
  return text.join(' ').replace(/\s+/g, ' ').trim()
}

export async function readWebpage(url: string, signal: AbortSignal) {
  const { mime, body } = await request({ url, method: 'GET' }, signal)
  if (!readable.has(mime)) throw new ExternalError(t('仅支持网页和公开文本资料。', 'Only public pages and text are supported.'))
  const text = mime.includes('html') ? textOf(parse(body)) : body
  if (!text.trim()) throw new ExternalError(t('网页没有可读取的正文。', 'The page has no readable text.'))
  return textResult(url, text)
}

function rssField(item: string, name: string) {
  const start = item.indexOf('<' + name + '>')
  const end = item.indexOf('</' + name + '>')
  if (start < 0 || end < start) return ''
  const value = item.slice(start + name.length + 2, end).trim().replace(/^<!\[CDATA\[|\]\]>$/g, '')
  return textOf(parseFragment(value))
}

function bingResults(body: string) {
  if (!body.includes('<rss')) return []
  return body.split('<item>', 21).slice(1).map(item => ({
    title: rssField(item, 'title'), url: rssField(item, 'link'), snippet: rssField(item, 'description'),
  }))
}

function duckResults(body: string) {
  const results = new Map<string, Result>()
  for (const node of content(parse(body))) {
    if (!('tagName' in node) || node.tagName !== 'a') continue
    const classes = node.attrs.find(attr => attr.name === 'class')?.value.split(/\s+/)
    const href = node.attrs.find(attr => attr.name === 'href')?.value
    if (!href || !/^(?:https:)?\/\//i.test(href) || !classes) continue
    let link: URL
    try { link = new URL(href, 'https://duckduckgo.com') } catch { continue }
    const url = link.hostname === 'duckduckgo.com' && link.pathname === '/l/' ? link.searchParams.get('uddg') : link.href
    if (!url) continue
    if (classes.includes('result__a')) results.set(url, { title: textOf(node), url, snippet: '' })
    const result = results.get(url)
    if (result && classes.includes('result__snippet')) result.snippet = textOf(node)
    if (results.size >= 20) break
  }
  return results.values()
}

const providers = [
  { source: 'Bing', address: 'https://www.bing.com/search?format=rss', parse: bingResults },
  { source: 'DuckDuckGo', address: 'https://html.duckduckgo.com/html/', parse: duckResults },
]

export const searchTarget = providers.map(provider => new URL(provider.address).origin).join(' → ')

export async function searchWeb(query: string, signal: AbortSignal) {
  const failures: string[] = []
  for (const provider of providers) {
    const { source } = provider
    const url = new URL(provider.address)
    url.searchParams.set('q', query)
    const timeout = AbortSignal.timeout(5000)
    try {
      const { body, mime } = await request({ url: url.href, method: 'GET' }, AbortSignal.any([signal, timeout]))
      if (!readable.has(mime)) throw connectionError()
      const results: Result[] = []
      const output = () => JSON.stringify({ source, results, failures: failures.length ? failures : undefined })
      for (const item of provider.parse(body)) {
        const address = publicUrl(item.url.split('#', 1)[0])
        if (!address || !item.title || results.some(result => result.url === address)) continue
        results.push({ title: item.title.slice(0, 180), url: address, snippet: item.snippet.slice(0, 500) })
        if (byteLength(output()) > resultLimit) results.pop()
        if (results.length === 5) break
      }
      if (results.length) return output()
      failures.push(source + t(' 没有可用结果', ' had no usable results'))
    } catch {
      signal.throwIfAborted()
      failures.push(source + (timeout.aborted ? t(' 超时', ' timed out') : t(' 连接失败', ' failed')))
    }
  }
  throw new ExternalError(failures.join(' · ') + '。' + connectionError().message, 502)
}
