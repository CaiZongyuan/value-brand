import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import { z } from 'zod'
import { type App, type AppEnv, type Services, UserError } from '../../contracts/server.ts'
import { mcpConfig, mcpQuery } from '../../files/mcp.ts'
import { type Access, publicUrl, requestPublic, serverSecrets, textResult } from '../../files/network.ts'
import { mcpInput, pluginBase, webInput } from './plugin-input.ts'
import { widgetLimits } from './types.ts'

const request = z.strictObject({
  appId: z.string().min(1).max(160).regex(/^[^\s\p{C}]+$/u),
  name: z.enum(['web', 'mcp']),
  input: z.string().min(1).max(widgetLimits.request),
  connection: z.string().length(43).optional(),
})
const execution = z.strictObject({ ticket: z.uuid(), request })
const limit = bodyLimit({ maxSize: 16 * 1024, onError: () => { throw new UserError('插件请求过大', 413) } })
const invalid = () => new UserError('请检查插件及输入参数')
const denied = () => new UserError('插件授权已失效，请重新确认', 403)
const busy = () => new UserError('插件请求过多，请稍后重试', 429)

function pageText(html: string) {
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html)]
  const text: string[] = []
  while (nodes.length) {
    const node = nodes.pop()!
    if ('value' in node) text.push(node.value)
    if (['head', 'script', 'style', 'template', 'noscript', 'svg'].includes(node.nodeName)) continue
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i])
    }
  }
  return text.join(' ').replace(/\s+/g, ' ').trim()
}

async function webpage(url: URL, access: Access) {
  // Redirects would send a second request to a target the user never reviewed.
  const response = await requestPublic(url, access)
  if (!response.ok) throw new UserError('请使用可直接访问的公开网页地址', 502)
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!mime || !['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown', 'application/json',
    'text/xml', 'application/xml', 'application/rss+xml'].includes(mime)) throw new UserError('只支持公开网页和文本', 415)
  const body = await response.text()
  const text = mime.includes('html') ? pageText(body) : body
  if (!text.trim()) throw new UserError('网页没有可读取的正文', 502)
  return textResult(url.href, text, 12000)
}

export function mountWidgetPlugins(app: App, services: Pick<Services, 'db'>): void {
  const session = services.db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
  const grants = new Map<string, { user: string; session: string; issued: number; digest: string }>()
  const key = randomBytes(32)
  let active = 0

  function access(c: Context<AppEnv>) {
    c.header('Cache-Control', 'no-store')
    const user = c.get('user')?.id
    const login = c.get('authSession')?.id
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15000)])
    const check = () => {
      if (!login || !user || c.req.header('X-Expected-User') !== user || !services.db.isOpen ||
        !session.get(login, user, new Date().toISOString())) throw new UserError('请重新登录', 401)
      if (signal.aborted) throw new UserError('插件调用已取消或超时', 408)
    }
    check()
    return { user, login, signal, check }
  }

  function connection(config: NonNullable<ReturnType<typeof mcpConfig>>) {
    return createHmac('sha256', key).update(JSON.stringify([config.endpoint.href, config.names, process.env.MCP_TOKEN])).digest('base64url')
  }

  app.get(pluginBase + '/mcp', c => {
    access(c)
    const config = mcpConfig()
    if (!config) throw denied()
    return c.json({ origin: config.endpoint.origin, connection: connection(config) })
  })

  function prepare(call: z.infer<typeof request>) {
    if (call.name === 'web') {
      const address = webInput(call.input)
      if (!address || call.connection) throw invalid()
      const url = publicUrl(address)
      return (access: Access) => webpage(url, access)
    }
    const query = mcpInput(call.input)
    if (!query) throw invalid()
    const config = mcpConfig()
    if (!config || !config.names.includes(query.tool) || connection(config) !== call.connection) throw denied()
    return (access: Access) => mcpQuery(config, query.tool, query.arguments, access)
  }

  // Only a short-lived fingerprint survives the approval request. Spent tickets still count against the minute budget.
  function digest(call: z.infer<typeof request>) {
    return createHash('sha256').update(JSON.stringify(call)).digest('hex')
  }

  app.post(pluginBase + '/approve', limit, async c => {
    const caller = access(c)
    const parsed = request.safeParse(await c.req.json().catch(() => null))
    caller.check()
    if (!parsed.success) throw invalid()
    const issued = Date.now()
    let count = 0
    for (const [ticket, grant] of grants) {
      if (issued - grant.issued >= 60000) grants.delete(ticket)
      else if (grant.user === caller.user) count++
    }
    if (count >= 16 || grants.size >= 512) throw busy()
    prepare(parsed.data)
    const ticket = randomUUID()
    grants.set(ticket, { user: caller.user, session: caller.login, issued, digest: digest(parsed.data) })
    return c.json({ ticket })
  })

  app.post(pluginBase + '/run', limit, async c => {
    const caller = access(c)
    const parsed = execution.safeParse(await c.req.json().catch(() => null))
    caller.check()
    if (!parsed.success) throw invalid()
    const grant = grants.get(parsed.data.ticket)
    if (!grant || grant.session !== caller.login || grant.user !== caller.user || Date.now() - grant.issued >= 30000 ||
      grant.digest !== digest(parsed.data.request)) throw denied()
    grant.digest = ''
    if (active >= 8) throw busy()
    const execute = prepare(parsed.data.request)
    const secrets = serverSecrets()
    active++
    try {
      const result = await execute(caller)
      caller.check()
      let { text, truncated } = JSON.parse(result)
      for (const secret of secrets) {
        if (secret) text = text.replaceAll(secret, '[已隐藏]')
      }
      return c.json({ value: truncated ? text + '…' : text })
    } catch (error) {
      caller.check()
      if (error instanceof UserError && error.status !== 401) throw error
      throw new UserError('外部服务暂时不可用，请稍后重试', 502)
    } finally {
      active--
    }
  })
}
