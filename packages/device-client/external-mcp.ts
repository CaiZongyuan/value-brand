import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { t } from '../ui/i18n.ts'
import { byteLength, connectionError, ExternalError, publicKey, request, textResult } from './external-network.ts'

export type McpConfig = { endpoint: string; names: string[]; token: string }
export type McpQuery = { tool: string; arguments: Record<string, string | number | boolean> }

function denied() {
  return new ExternalError(t('此工具未获只读查询授权。', 'This tool is not authorized for read-only queries.'), 403)
}

function describe(tool: Tool, token: string) {
  if (tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint || tool.execution?.taskSupport === 'required') return
  const fields: Record<string, string> = {}
  const { required = [], properties = {} } = tool.inputSchema
  for (const [key, property] of Object.entries(properties)) {
    if (!publicKey(key) || token && key.includes(token)) continue
    const type = property && typeof property === 'object' && 'type' in property ? property.type : undefined
    if (typeof type === 'string' && ['string', 'number', 'integer', 'boolean'].includes(type)) fields[key] = type
  }
  if (required.length > 16 || required.some(key => !Object.hasOwn(fields, key))) return
  const keys = [...new Set([...required, ...Object.keys(fields)])].slice(0, 16)
  const open = !tool.inputSchema.properties && tool.inputSchema.additionalProperties !== false
  return { name: tool.name, arguments: Object.fromEntries(keys.map(key => [key, fields[key]])), required, open }
}

type ReadOnlyTool = NonNullable<ReturnType<typeof describe>>

async function discover(client: Client, config: McpConfig, signal: AbortSignal) {
  const { ListToolsResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const tools: ReadOnlyTool[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 3; page++) {
    signal.throwIfAborted()
    const result = await client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { signal })
    for (const tool of result.tools) {
      if (!config.names.includes(tool.name)) continue
      if (seen.has(tool.name)) throw denied()
      seen.add(tool.name)
      const safe = describe(tool, config.token)
      if (safe) tools.push(safe)
    }
    cursor = result.nextCursor
    if (!cursor) return tools
  }
  throw new ExternalError(t('MCP 工具列表超过三页。', 'The MCP tool list exceeds three pages.'))
}

function verify(tools: ReadOnlyTool[], query: McpQuery) {
  const tool = tools.find(item => item.name === query.tool)
  if (!tool) throw denied()
  const missing = tool.required.some(key => !Object.hasOwn(query.arguments, key))
  const mismatch = !tool.open && Object.entries(query.arguments).some(([key, value]) => {
    const type = tool.arguments[key]
    return type === 'integer' ? !Number.isSafeInteger(value) : type !== typeof value
  })
  if (missing || mismatch) throw new ExternalError(t('请用 mcp_list 核对参数名称和类型。', 'Check names and types using mcp_list.'))
}

export async function requestMcp(config: McpConfig, signal: AbortSignal, query?: McpQuery) {
  const [{ Client }, { StreamableHTTPClientTransport }, { CallToolResultSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ])
  signal.throwIfAborted()
  const client = new Client({ name: 'value-brand', version: '1.0' })
  const { endpoint, token } = config
  let requests = 0
  let session: string | null = null
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { redirect: 'error' },
    fetch: async (url, init) => {
      signal.throwIfAborted()
      // Do not subscribe to a server-initiated stream or enable OAuth redirects.
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      if (String(url) !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string'
        || ++requests > 6 || byteLength(init.body) > 8192) throw denied()
      const { method } = JSON.parse(init.body)
      if (!['initialize', 'notifications/initialized', 'tools/list', 'tools/call'].includes(method)) throw denied()
      const headers = new Headers(init.headers)
      if (token) headers.set('authorization', 'Bearer ' + token)
      const reply = await request({ url: endpoint, method: 'POST', headers: Object.fromEntries(headers), body: init.body }, signal)
      const responseHeaders = new Headers({ 'content-type': reply.mime })
      if (reply.session) {
        if (!/^[!-~]{1,256}$/.test(reply.session) || session && session !== reply.session) throw denied()
        session = reply.session
        responseHeaders.set('mcp-session-id', session)
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202, headers: responseHeaders })
      if (reply.status !== 200 || !['application/json', 'text/event-stream'].includes(reply.mime)) throw connectionError()
      return new Response(reply.body, { headers: responseHeaders })
    },
  })
  try {
    await client.connect(transport, { signal })
    if (!client.getServerCapabilities()?.tools) throw denied()
    const tools = await discover(client, config, signal)
    signal.throwIfAborted()
    const listed = tools.map(({ open, ...info }) => info)
    if (!query) return { tools: listed }
    verify(tools, query)
    const params = { name: query.tool, arguments: query.arguments }
    const result = await client.request({ method: 'tools/call', params }, CallToolResultSchema, { signal })
    signal.throwIfAborted()
    if (result.isError) throw new ExternalError(t('外部查询失败，请核对查询条件。', 'MCP query failed. Check the arguments.'))
    let text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      || JSON.stringify(result.structuredContent ?? {})
    for (const secret of [token, session]) {
      if (secret) text = text.replaceAll(secret, '[已隐藏]')
    }
    return { tools: listed, output: textResult(query.tool, text) }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ExternalError) throw error
    throw connectionError()
  } finally {
    await client.close()
  }
}
