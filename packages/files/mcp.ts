import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { UserError } from '../contracts/server.ts'
import { checkPublicInput, publicUrl, requestPublic, serverSecrets, textResult, type Access } from './network.ts'

interface Config {
  endpoint: URL
  names: string[]
}

export const argumentName = /^[a-zA-Z][\w-]{0,39}$/
const sensitiveName = /^(?:constructor|prototype|authorization|password|access[_-]?token|token|api[_-]?key|cookie|secret)$/i
const allowedTypes = ['string', 'number', 'integer', 'boolean']

// One administrator-selected HTTPS server. Model input cannot supply transport or credentials.
export function mcpConfig(): Config | undefined {
  const secrets = serverSecrets()
  const names = (process.env.MCP_TOOLS ?? '').split(',').map(s => s.trim())
    .filter(name => /^[\w.-]{1,64}$/.test(name) && !secrets.some(secret => secret && name.includes(secret)))
  if (!names.length || !process.env.MCP_URL || /[?#]/.test(process.env.MCP_URL)) return
  try {
    const endpoint = publicUrl(process.env.MCP_URL)
    if (endpoint.protocol === 'https:' && !endpoint.search) return { endpoint, names: [...new Set(names)].slice(0, 20) }
  } catch {
    return
  }
}

// Do not compile remote schemas or give server instructions, descriptions or defaults to the model.
function describe(tool: Tool) {
  if (!tool.annotations?.readOnlyHint || tool.annotations.destructiveHint || tool.execution?.taskSupport === 'required') return
  const fields: Record<string, string> = {}
  const { required = [], properties = {} } = tool.inputSchema
  for (const [key, property] of Object.entries(properties)) {
    if (!argumentName.test(key) || sensitiveName.test(key)) continue
    const type = property && 'type' in property ? property.type : undefined
    if (typeof type === 'string' && allowedTypes.includes(type)) fields[key] = type
  }
  if (required.some(key => !Object.hasOwn(fields, key)) || required.length > 16) return
  const keys = [...new Set([...required, ...Object.keys(fields)])].slice(0, 16)
  const open = !tool.inputSchema.properties && tool.inputSchema.additionalProperties !== false
  return { name: tool.name, arguments: Object.fromEntries(keys.map(key => [key, fields[key]])), required, open }
}

type ReadOnlyTool = NonNullable<ReturnType<typeof describe>>

async function discover(client: Client, names: string[], signal: AbortSignal) {
  const { ListToolsResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const tools: ReadOnlyTool[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 3; page++) {
    const result = await client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { signal })
    for (const tool of result.tools) {
      if (!names.includes(tool.name)) continue
      if (seen.has(tool.name)) throw new UserError('外部工具名称重复，请管理员检查配置。', 502)
      seen.add(tool.name)
      const safe = describe(tool)
      if (safe) tools.push(safe)
    }
    cursor = result.nextCursor
    if (!cursor) return tools
  }
  throw new UserError('外部工具列表过长，请管理员缩小服务范围。', 502)
}

async function withTools<T>(config: Config, access: Access,
  use: (tools: ReadOnlyTool[], client: Client, signal: AbortSignal) => T | Promise<T>) {
  const { endpoint, names } = config
  const signal = AbortSignal.any([access.signal, AbortSignal.timeout(10000)])
  const token = process.env.MCP_TOKEN
  const check = () => {
    access.check()
    if (signal.aborted) throw new UserError('外部查询超时，请稍后重试。', 408)
    const current = mcpConfig()
    if (current?.endpoint.href !== endpoint.href || current.names.join(',') !== names.join(',') || process.env.MCP_TOKEN !== token) {
      throw new UserError('查询工具授权已变更。', 403)
    }
  }
  check()
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ])
  check()
  const client = new Client({ name: 'value-brand', version: '1.0' })
  let requests = 0
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { redirect: 'error' },
    fetch: async (url, init) => {
      check()
      // No long-lived event subscription or server-initiated work.
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      if (String(url) !== endpoint.href || init?.method !== 'POST' || typeof init.body !== 'string'
        || ++requests > 6 || Buffer.byteLength(init.body) > 8192) throw new UserError('查询超出允许范围。')
      const { method } = JSON.parse(init.body)
      if (!['initialize', 'notifications/initialized', 'tools/list', 'tools/call'].includes(method)) {
        throw new UserError('不支持该外部操作。', 403)
      }
      const headers = new Headers(init.headers)
      if (token) headers.set('authorization', `Bearer ${token}`)
      const response = await requestPublic(endpoint, { signal, check }, { headers, body: init.body })
      if (response.status === 401 || response.status === 403) throw new UserError('外部查询认证失败，请联系管理员。', 401)
      if (!response.ok) throw new UserError(`外部查询服务返回 HTTP ${response.status}，请稍后重试。`, 502)
      return response
    },
  })
  try {
    await client.connect(transport, { signal })
    const tools = await discover(client, names, signal)
    check()
    const output = await use(tools, client, signal)
    check()
    return output
  } catch (error) {
    check()
    if (error instanceof UserError) throw error
    throw new UserError('外部查询服务连接或协议失败，请稍后重试或联系管理员。', 502)
  } finally {
    await client.close()
  }
}

export function mcpList(config: Config, access: Access) {
  return withTools(config, access, tools => tools.map(({ open, ...info }) => info))
}

export async function mcpStatus(access: Access) {
  const config = mcpConfig()
  if (!config) return { mcpTools: [], mcpStatus: process.env.MCP_URL || process.env.MCP_TOOLS ? 'invalid' : 'disabled' }
  try {
    const tools = await mcpList(config, access)
    return { mcpTools: tools.map(tool => tool.name), mcpStatus: tools.length ? 'ready' : 'empty' }
  } catch (error) {
    const status = error instanceof UserError ? error.status : 502
    const states: Record<number, string> = { 401: 'unauthorized', 403: 'blocked', 408: 'timeout' }
    return { mcpTools: [], mcpStatus: states[status] ?? 'unavailable' }
  }
}

export async function mcpQuery(config: Config, name: string, args: Record<string, unknown>, access: Access) {
  if (!config.names.includes(name)) throw new UserError('此工具未获只读查询授权。', 403)
  if (Object.keys(args).length > 16 || Buffer.byteLength(JSON.stringify(args)) > 4096) {
    throw new UserError('请缩短外部查询条件。')
  }
  for (const [key, value] of Object.entries(args)) {
    if (sensitiveName.test(key)) throw new UserError('请移除私密参数后再查询。', 403)
    if (typeof value === 'string') {
      checkPublicInput(value)
      if (/^https?:\/\//i.test(value.trim())) publicUrl(value)
    }
  }
  return withTools(config, access, async (tools, client, signal) => {
    const tool = tools.find(tool => tool.name === name)
    if (!tool) throw new UserError('此工具未获只读查询授权。', 403)
    if (tool.required.some(key => !Object.hasOwn(args, key))) throw new UserError('缺少必填参数，请用 mcp_list 核对。')
    if (!tool.open) {
      for (const [key, value] of Object.entries(args)) {
        const type = tool.arguments[key]
        if (type === 'integer' ? !Number.isInteger(value) : type !== typeof value) {
          throw new UserError('外部查询参数不匹配，请用 mcp_list 核对。')
        }
      }
    }
    const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
    const result = await client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { signal })
    if (result.isError) throw new UserError('外部查询失败，请核对查询条件。')
    const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      || JSON.stringify(result.structuredContent ?? {})
    return textResult(name, text, 10000)
  })
}
