const { createHash } = require('node:crypto')

class ToolError extends Error {}
const denied = () => new ToolError('仅支持已发现的只读 MCP 查询')
const toolName = /^[\w.-]{1,64}$/
const argumentName = /^[a-zA-Z][\w-]{0,39}$/
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validateArguments(args, publicURL) {
  if (!isRecord(args) || Object.keys(args).length > 16 || Buffer.byteLength(JSON.stringify(args)) > 4096) throw denied()
  for (const [name, value] of Object.entries(args)) {
    if (!argumentName.test(name) || /^(?:constructor|prototype)$/i.test(name)) throw denied()
    if (typeof value === 'string') {
      if (/^https?:\/\//i.test(value.trim())) publicURL(value.trim())
    } else if (typeof value !== 'boolean' && !Number.isFinite(value)) throw denied()
  }
}

function listResult({ body, headers }, id) {
  let reply
  if (/^text\/event-stream\b/i.test(headers['content-type'])) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
      if (!data) continue
      const message = JSON.parse(data)
      if (message.id !== id) continue
      if (reply) throw denied()
      reply = message
    }
  } else {
    reply = JSON.parse(body)
  }
  if (reply?.jsonrpc !== '2.0' || reply.id !== id || reply.error || !Array.isArray(reply.result?.tools)) throw denied()
  return reply.result
}

function appendPage(previous, page) {
  const list = previous ?? { tools: new Map(), pages: 0, expires: Date.now() + 30_000 }
  if (++list.pages > 3 || (page.nextCursor && (list.pages === 3 || typeof page.nextCursor !== 'string'))) throw denied()
  for (const tool of page.tools) {
    const name = tool?.name
    if (typeof name !== 'string' || !toolName.test(name)) continue
    if (list.tools.has(name) || list.tools.size >= 4096) throw denied()
    const readOnly = tool.annotations?.readOnlyHint === true && !tool.annotations.destructiveHint
      && tool.execution?.taskSupport !== 'required'
    list.tools.set(name, readOnly)
  }
  list.cursor = page.nextCursor
  return list
}

// The renderer owns user approvals. Independently require a fresh, complete list from this exact
// endpoint and MCP session before accepting a tools/call, even for stateless servers.
function mcpRequest(url, headers, raw, discoveries, checkPublic, publicURL) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 8192) throw denied()
  const message = JSON.parse(raw)
  if (message?.jsonrpc !== '2.0' || Object.keys(message).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key))) {
    throw denied()
  }
  const { method, params = {}, id } = message
  if (!isRecord(params)) throw denied()
  if (method === 'notifications/initialized') {
    if (id !== undefined || Object.keys(params).length) throw denied()
  } else if (!Number.isSafeInteger(id) && !(typeof id === 'string' && id.length <= 128)) throw denied()

  // Reserialize the parsed object so duplicate JSON keys cannot change the checked method on the wire.
  const body = JSON.stringify(message)
  checkPublic(body)
  headers['content-type'] = 'application/json'
  headers.accept = 'application/json, text/event-stream'
  const token = headers.authorization?.slice(7)
  const scope = createHash('sha256').update(JSON.stringify([
    url.href, token, headers['mcp-session-id'], headers['mcp-protocol-version'],
  ])).digest('hex')
  const previous = discoveries.get(scope)
  const pending = {}
  if (method === 'initialize') {
    discoveries.delete(scope)
    if (Object.keys(params).some(key => !['protocolVersion', 'capabilities', 'clientInfo'].includes(key))) throw denied()
  } else if (method === 'tools/call') {
    if (Object.keys(params).some(key => !['name', 'arguments'].includes(key)) || !previous?.tools?.get(params.name)
        || previous.cursor || previous.expires <= Date.now()) throw denied()
    validateArguments(params.arguments === undefined ? {} : params.arguments, publicURL)
    discoveries.delete(scope)
  } else if (method === 'tools/list') {
    if (Object.keys(params).some(key => key !== 'cursor')) throw denied()
    if (params.cursor !== undefined && (!previous?.cursor || params.cursor !== previous.cursor || previous.expires <= Date.now())) {
      throw denied()
    }
    // Revoke the previous list immediately. A late answer cannot revive it after another discovery.
    discoveries.delete(scope)
    if (discoveries.size >= 16) discoveries.delete(discoveries.keys().next().value)
    discoveries.set(scope, pending)
  } else if (method !== 'notifications/initialized') throw denied()

  function receive(response) {
    if (token && (response.body.includes(token) || Object.values(response.headers).some(value => value.includes(token)))) {
      throw new ToolError('外部服务返回了认证信息')
    }
    if (method !== 'tools/list' || response.status !== 200) return
    if (discoveries.get(scope) !== pending) throw denied()
    const page = listResult(response, id)
    discoveries.set(scope, appendPage(params.cursor ? previous : undefined, page))
  }
  return { body, receive }
}

module.exports = { mcpRequest, ToolError }
