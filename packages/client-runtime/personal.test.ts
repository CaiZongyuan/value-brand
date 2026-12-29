import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from 'vitest'
import { personalEndpoint, personalReply, type PersonalConfig, type PersonalTurn } from './personal'

const config: PersonalConfig = { provider: 'openai', model: 'local-model', baseUrl: 'https://provider.test/v1/' }

test('only separate, credential-free provider endpoints can be selected', () => {
  const instance = 'https://server.test'
  const endpoint = (baseUrl: string) => personalEndpoint({ ...config, baseUrl }, [instance])
  for (const address of [instance + '/api', instance + '.:443/api', 'https://USER:pass@provider.test', 'https://provider.test/?key=value',
    'https://provider.test/#key', 'http://provider.test', 'file:///local', 'bad', '']) {
    expect(endpoint(address)).toBeUndefined()
  }
  const full = 'https://provider.test/v1/chat/completions'
  expect(endpoint(config.baseUrl)).toBe(full)
  expect(endpoint('https://provider.test')).toBe(full)
  expect(endpoint(full)).toBe(full)
  expect(endpoint('http://127.0.0.1:8080/api/')).toBe('http://127.0.0.1:8080/api/chat/completions')
  const emulator = 'http://10.0.2.2:8080/v1'
  expect(endpoint(emulator)).toBeUndefined()
  expect(personalEndpoint({ ...config, baseUrl: emulator }, [], true)).toBe(emulator + '/chat/completions')
  expect(personalEndpoint({ ...config, provider: 'anthropic' }, [])).toBe('https://provider.test/v1/messages')
})

test('local provider receives only completed personal turns and the current question, streams both APIs and never follows redirects', async () => {
  const requests: { path?: string; auth?: string; key?: string; cookie?: string; body: unknown }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie,
      key: String(req.headers['x-api-key'] ?? ''), body: body && JSON.parse(body) })
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/instance' }).end()
      return
    }
    if (req.url === '/bad-key') {
      res.writeHead(401).end('private error with mock-key')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    if (req.url === '/v1/messages') {
      res.write('event: content_block_delta\ndata: {"delta":{"text":"reply"}}\n\n')
      res.end('data: {"type":"message_stop"}\n\n')
      return
    }
    res.write('data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\n')
    res.write('data: {"choices":[')
    res.end('{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test address')
    const origin = 'http://127.0.0.1:' + address.port
    const updates: string[] = []
    const send = (path: string, turns: PersonalTurn[], provider: PersonalConfig['provider'] = 'openai') =>
      personalReply({ ...config, baseUrl: origin + path, provider }, 'mock-key', turns, new AbortController().signal,
        text => updates.push(text))
    const first = { id: '1', prompt: 'hello' }
    const result = await send('/v1/chat/completions', [first])
    expect(result).toEqual({ answer: '你好' })
    expect(updates).toEqual(['你', '你好'])
    const second = { id: '3', prompt: 'continue' }
    await send('/v1/chat/completions', [{ ...first, ...result }, { id: '2', prompt: 'stopped' }, second])
    expect(requests[1]).toEqual({
      path: '/v1/chat/completions', auth: 'Bearer mock-key', key: '', cookie: undefined,
      body: { stream: true, model: config.model, messages: [
        { role: 'user', content: 'hello' }, { role: 'assistant', content: '你好' }, { role: 'user', content: 'continue' },
      ] },
    })
    expect(await send('/v1/messages', [first], 'anthropic')).toEqual({ answer: 'reply' })
    expect(requests[2]).toMatchObject({ auth: undefined, key: 'mock-key', body: { max_tokens: 4096 } })
    expect(await send('/bad-key', [first])).toEqual({ issue: 'auth' })
    expect(await send('/redirect', [first])).toEqual({ issue: 'network' })
    expect(requests).toHaveLength(5)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
