import { once } from 'node:events'
import { createServer } from 'node:http'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { afterEach, expect, it, vi } from 'vitest'
import { createClient } from '../../client-runtime/index.ts'
import { jsonPost, type Message } from '../../contracts/index.ts'
import type { DeviceInfo, DeviceRegistration } from '../../contracts/device.ts'
import { connectMcp, disconnectMcp } from '../../device-client/external.ts'
import { createDeviceHost, type Approval } from '../../device-client/host.ts'
import { runLoop } from '../../device-runtime/core.ts'
import { requestFor } from '../../device-ui/request.ts'
import { host } from './host.ts'

const send = fetch
const identity = 'local:instance:user'
const site = 'https://events.example.com'
const page = { name: 'read_webpage', args: { url: site + '/tickets' }, methods: ['GET'] } as const
const mcp = { name: 'mcp_query', args: { tool: 'tickets', arguments: {} },
  methods: ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'] } as const

afterEach(() => {
  disconnectMcp(identity)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each([page, mcp])('rejects a late $name approval after stop before the next heartbeat', async tool => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  const server = await host()
  const login = await server.login()
  const methods: string[] = []
  await using local = createServer(async (req, res) => {
    if (req.url === '/tickets') {
      methods.push('GET')
      res.writeHead(200, { 'content-type': 'text/plain' }).end('three tickets')
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const { method, params, id } = JSON.parse(body)
    methods.push(method)
    const reply = (result: object) => res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') reply({ protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'tickets', version: '1' } })
    else if (method === 'notifications/initialized') res.writeHead(202).end()
    else if (method === 'tools/list') reply({ tools: [
      { name: 'tickets', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
    ] })
    else reply({ content: [{ type: 'text', text: 'three tickets' }] })
  })
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  const address = local.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback port')
  const pings: number[] = []
  const requests: Promise<Response>[] = []
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/')) {
      const request = Promise.resolve(server.app.request(url, init))
      requests.push(request)
      const response = await request
      if (url.endsWith('/ping')) pings.push(response.status)
      return response
    }
    if (!url.startsWith(site + '/')) throw new Error('Unexpected destination')
    const response = await send('http://127.0.0.1:' + address.port + new URL(url).pathname, init)
    return new Response(response.body, { status: response.status, headers: response.headers })
  })
  const { api } = createClient('', login.token)
  const registration: DeviceRegistration = { name: 'Phone', platform: 'android', localOnly: true, tools: [tool.name] }
  const { id: deviceId } = await api<DeviceInfo>('/api/devices/register', jsonPost(registration))
  const messages = '/api/conversations/' + server.chat.main(login.user) + '/messages'
  server.session.tools = [{ name: tool.name, local: true, description: 'tickets', parameters: { type: 'object' } }]
  let approval: Approval | undefined
  const failed = vi.fn()
  const client = createDeviceHost({
    api, identity, registration, failed,
    runner: (job, _, hooks, signal) => runLoop(new MemoryStorage(), job, hooks, signal),
    change(state) { approval = state.approval },
  })
  const step = vi.spyOn(server.session, 'step')
  async function ask(clientMessageId: string) {
    step.mockResolvedValueOnce({ kind: 'turn', turn: { text: '', calls: [{ id: 'lookup', name: tool.name, args: tool.args }] } })
    await api(messages, jsonPost({ text: '查余票', clientMessageId, execution: { deviceId, allowHandoff: false } }))
    client.wake()
    const current = await vi.waitFor(() => {
      if (!approval) throw new Error('Waiting for device approval')
      return approval
    })
    const request = requestFor(current.call, { ...current, storageKey: identity, platform: 'android', adapters: {} })!
    return { ...current, read: () => request.read(new AbortController().signal) }
  }
  try {
    if (tool === mcp) {
      await connectMcp(identity, { endpoint: site + '/mcp', names: ['tickets'], token: '' }, new AbortController().signal)
      expect(methods.splice(0)).toEqual(mcp.methods.slice(0, 3))
    }
    const first = await ask('allowed')
    expect(methods).toEqual([])
    const preview = await first.read()
    if (preview.kind !== 'file') throw new Error('Expected text preview')
    expect(preview.text).toContain('three tickets')
    expect(methods.splice(0)).toEqual(tool.methods)
    first.resolve({ text: preview.text })
    await expect(first.read()).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(async () => expect((await api<Message[]>(messages)).at(-1)?.status).toBe('sent'))
    const late = await ask('cancelled')
    const stop = '/api/runs/' + late.job.runId + '/stop'
    expect(await api(stop, jsonPost({}))).toMatchObject({ status: 'stopped' })
    const result = await Promise.allSettled([late.read()])
    expect(methods).toEqual([])
    expect(result[0].status).toBe('rejected')
    await vi.waitFor(() => expect(approval).toBeUndefined())
    expect(pings).toEqual([200, 409])
    expect(step.mock.calls.map(([input]) => input.kind)).toEqual(['generate', 'tool', 'generate', 'finish', 'generate'])
    expect(failed).not.toHaveBeenCalled()
    expect((await api<Message[]>(messages)).at(-1)?.status).toBe('stopped')
  } finally {
    client.close()
    await Promise.allSettled(requests)
    server.close()
  }
})
