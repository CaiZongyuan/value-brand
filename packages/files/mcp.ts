import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { UserError } from '../contracts/server.ts'
import { publicUrl, requestPublic, type Access } from './network.ts'

// One administrator-selected HTTPS server. Model input cannot supply transport or credentials.
export function mcpConfig() {
  const names = (process.env.MCP_TOOLS ?? '').split(',').map(s => s.trim()).filter(s => /^[\w.-]{1,64}$/.test(s))
  if (!names.length || !process.env.MCP_URL) return
  try {
    const endpoint = publicUrl(process.env.MCP_URL)
    if (endpoint.protocol === 'https:' && !endpoint.search) return { endpoint, names: [...new Set(names)].slice(0, 20) }
  } catch {
    return
  }
}

export async function mcpQuery(endpoint: URL, name: string, args: Record<string, unknown>, access: Access) {
  if (Object.keys(args).length > 16 || Buffer.byteLength(JSON.stringify(args)) > 4096) {
    throw new UserError('请缩短外部查询条件。')
  }
  const token = process.env.MCP_TOKEN
  const check = () => {
    access.check()
    const current = mcpConfig()
    if (current?.endpoint.href !== endpoint.href || !current.names.includes(name) || process.env.MCP_TOKEN !== token) {
      throw new UserError('查询工具授权已变更。', 403)
    }
  }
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
        || ++requests > 5 || Buffer.byteLength(init.body) > 8192) throw new UserError('查询超出允许范围。')
      const headers = new Headers(init.headers)
      if (token) headers.set('authorization', `Bearer ${token}`)
      return requestPublic(endpoint, { signal: access.signal, check }, { headers, body: init.body })
    },
  })
  const options = { signal: access.signal }
  try {
    await client.connect(transport, options)
    // Only inspect advertised capabilities. Never compile server-supplied JSON schemas.
    const { tools } = await client.request({ method: 'tools/list' }, ListToolsResultSchema, options)
    const tool = tools.find(tool => tool.name === name)
    if (!tool?.annotations?.readOnlyHint || tool.annotations.destructiveHint || tool.execution?.taskSupport === 'required') {
      throw new UserError('此工具未获只读查询授权。', 403)
    }
    check()
    const result = await client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, options)
    check()
    if (result.isError) throw new UserError('外部查询失败，请核对查询条件。')
    const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      || JSON.stringify(result.structuredContent ?? {})
    return JSON.stringify({ source: name, text: text.slice(0, 10000), truncated: text.length > 10000 })
  } finally {
    await client.close()
  }
}
