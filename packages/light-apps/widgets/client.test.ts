import { afterEach, expect, test, vi } from 'vitest'
import type { ServerInfo, Session } from '../../client-runtime'
import { appRequest, instanceHost, personalHost } from './client'

const server = 'https://demo.example.test'
const session: Session = { token: 'local', server, serverId: 'sample', user: { id: 'alice', name: 'Alice', role: 'user', email: 'a@example.test' } }
const info: ServerInfo = { id: 'sample', name: 'Example', version: 1, community: false, development: true, realtime: null, model: null }

afterEach(() => vi.unstubAllGlobals())

test('only deliberate app requests open the local editor', () => {
  for (const text of ['帮我做一个旅行预算计算器', '做一个轻应用，记录睡眠', 'Build a running app', '帮我写个小程序']) {
    expect(appRequest(text)).toBe(text)
  }
  for (const text of ['不要做一个计算器', '怎么开发一个小程序？', 'What do I pack for a trip?', '给我做一份出行清单', '/application', 'How can I build an app?']) {
    expect(appRequest(text)).toBeUndefined()
  }
  expect(appRequest('/app')).toBe('')
  expect(appRequest('/app  记录咖啡开支')).toBe('记录咖啡开支')
})

test('issuer capability gates development, agent, collaboration and watch entry points', async () => {
  const api = vi.fn().mockResolvedValue({ text: 'ok' })
  const legacy = instanceHost('demo', session, info, api)
  expect(legacy.develop).toBeUndefined()
  expect(legacy.collaborative).toBe(false)
  expect(legacy.plugins).toBe(false)
  const host = instanceHost('demo',session,{...info, capabilities:{widgetModel:true,widgetPlugins:true,lightSpaces:true,lightWatches:true}},api)
  const signal = new AbortController().signal
  expect(api).not.toHaveBeenCalled()
  await expect(host.develop!('Make a widget',signal)).resolves.toBe('ok')
  await expect(host.model!('Explain this',signal)).resolves.toBe('ok')
  expect(api.mock.calls.map(([url, options]) => [url,JSON.parse(options.body),options.signal])).toEqual([
    ['/api/light-apps/model', { purpose: 'develop', prompt: 'Make a widget' }, signal],
    ['/api/light-apps/model', { purpose: 'ask', prompt: 'Explain this' }, signal],
  ])
})

test('direct model requests include only explicitly supplied material and no previous personal messages', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' } }] }))
  vi.stubGlobal('fetch', request)
  const host = personalHost('alice', {
    config: { provider: 'openai', model: 'model', baseUrl: 'https://provider.test/chat/completions' },
    turns: [{id: 'private', prompt: 'Secret note', answer: 'Private answer'}], secret: 'fake-secret-key',
  })
  const signal = new AbortController().signal
  expect(personalHost('alice').model).toBeUndefined()
  expect(host.api).toBeUndefined()
  await expect(host.develop!('Create a travel checklist app',signal)).resolves.toBe('ok')
  expect(JSON.parse(request.mock.calls[0][1].body).messages).toEqual([{role: 'user', content:'Create a travel checklist app'}])
  await expect(host.model!('fake-secret-key',signal)).rejects.toThrow()
  expect(request).toHaveBeenCalledOnce()
})
