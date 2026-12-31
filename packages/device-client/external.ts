import { z } from 'zod'
import { t } from '../ui/i18n.ts'
import { requestMcp, type McpConfig } from './external-mcp.ts'
import { byteLength, ExternalError, publicKey, publicText, publicUrl, resultLimit } from './external-network.ts'
import { readWebpage, searchTarget, searchWeb } from './external-web.ts'

type Connection = {
  config: McpConfig
  controller: AbortController
  info?: { endpoint: string; names: string[]; tools: string[] }
}
const connections = new Map<string, Connection>()
const listeners = new Set<() => void>()
const toolName = z.string().regex(/^[\w.-]{1,64}$/)
const list = z.strictObject({ tool: toolName.optional() })
const query = z.strictObject({
  tool: toolName,
  arguments: z.record(z.string().refine(publicKey), z.union([z.string().max(500), z.number(), z.boolean()])),
})
const page = z.strictObject({ url: z.string().max(4096) })
const search = z.strictObject({ query: z.string().min(1).max(200) })

export function mcpConnection(scope: string) {
  return connections.get(scope)?.info
}

export function hasMcp(scope: string): boolean {
  return !!mcpConnection(scope)
}

export function subscribeMcp(update: () => void): () => void {
  listeners.add(update)
  return () => { listeners.delete(update) }
}

export function disconnectMcp(scope: string) {
  const previous = connections.get(scope)
  if (!previous) return
  connections.delete(scope)
  previous.controller.abort()
  for (const update of listeners) update()
}

export async function connectMcp(scope: string, input: McpConfig, signal: AbortSignal) {
  signal.throwIfAborted()
  const token = input.token.trim()
  const endpoint = publicUrl(input.endpoint.trim(), token)
  const names = [...new Set(input.names.map(name => name.trim()))]
  if (!scope || !endpoint || endpoint.includes('?') || (token && !/^[a-zA-Z0-9._~+/-]+={0,2}$/.test(token))
    || byteLength('Bearer ' + token) > 4096
    || !names.length || names.length > 20 || names.some(name => !toolName.safeParse(name).success || !publicText(name, token))) {
    throw new ExternalError(t('请核对公网 HTTPS 地址、工具名称和访问令牌。', 'Check the public HTTPS address, tool names and access token.'))
  }
  disconnectMcp(scope)
  const controller = new AbortController()
  const connection: Connection = { config: { endpoint, names, token }, controller }
  connections.set(scope, connection)
  const deadline = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(15000)])
  try {
    const { tools } = await requestMcp(connection.config, deadline)
    deadline.throwIfAborted()
    if (!tools.length) throw new ExternalError(t('找不到获准的只读工具，请检查工具名称。', 'No authorized read-only tools found. Check tool names.'))
    connection.info = { endpoint, names: [...names], tools: tools.map(tool => tool.name) }
    for (const update of listeners) update()
    return connection.info
  } catch (error) {
    if (connections.get(scope) === connection) disconnectMcp(scope)
    throw error
  }
}

function publicValue(value: string, token?: string) {
  if (!publicText(value, token)) return false
  for (const [address] of value.matchAll(/https?:\/\/[^\s]+/gi)) {
    if (!publicUrl(address, token)) return false
  }
  return true
}

function prepare(scope: string, name: string, args: Record<string, unknown>) {
  if (!scope) return
  const connection = connections.get(scope)
  const token = connection?.config.token
  if (name === 'read_webpage') {
    const input = page.safeParse(args)
    const url = input.success && publicUrl(input.data.url, token)
    if (url) return { target: url, run: (signal: AbortSignal) => readWebpage(url, signal) }
    return
  }
  if (name === 'web_search') {
    const input = search.safeParse(args)
    if (!input.success || !input.data.query.trim() || !publicValue(input.data.query, token)) return
    return { target: searchTarget, run: (signal: AbortSignal) => searchWeb(input.data.query, signal) }
  }
  if (!connection?.info || (name !== 'mcp_list' && name !== 'mcp_query')) return
  const call = name === 'mcp_query' ? query.safeParse(args).data : undefined
  const input = name === 'mcp_list' ? list.safeParse(args).data : call
  if (!input) return
  if (input.tool && !connection.config.names.includes(input.tool)) return
  if (call && !connection.info.tools.includes(call.tool)) return
  if (call && (Object.keys(call.arguments).length > 16 || byteLength(JSON.stringify(call.arguments)) > 4096
    || Object.entries(call.arguments).some(([key, value]) => token && key.includes(token)
      || typeof value === 'string' && !publicValue(value, token)))) return
  return {
    target: [connection.config.endpoint, input.tool].filter(Boolean).join(' · '),
    async run(signal: AbortSignal) {
      const active = AbortSignal.any([signal, connection.controller.signal])
      const result = await requestMcp(connection.config, active, call)
      active.throwIfAborted()
      if (result.output) return result.output
      const tools = result.tools.filter(item => !input.tool || item.name === input.tool)
      const output = JSON.stringify({ tools })
      if (byteLength(output) <= resultLimit) return output
      return JSON.stringify({ names: tools.map(item => item.name), hint: 'Use mcp_list with a tool name.' })
    },
  }
}

export function externalTarget(scope: string, name: string, args: Record<string, unknown>): string | undefined {
  return prepare(scope, name, args)?.target
}

export async function runExternal(scope: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const action = prepare(scope, name, args)
  if (!action) throw new ExternalError(t('请检查授权、公开网址和参数，移除私密信息。',
    'Check authorization and public inputs. Remove sensitive data.'), 403)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  const output = await action.run(deadline)
  deadline.throwIfAborted()
  return output
}
