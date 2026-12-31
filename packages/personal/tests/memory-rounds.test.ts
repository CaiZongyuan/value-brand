import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createAgent } from '../../agent/index.ts'
import { jsonPost } from '../../contracts/index.ts'
import type { Run } from '../../contracts/server.ts'
import { alice, host } from './host.ts'

function reply(delta: object, finish_reason: string) {
  const chunk = { id: 'completion', choices: [{ index: 0, delta, finish_reason }] }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test.each(['prompt', 'tool only'])('withdrawing a memory from the %s prevents Pi from sending it again', async location => {
  const { app, services, db } = host()
  const directory = mkdtempDisposableSync(join(import.meta.dirname, '.test-'))
  services.dir = directory.path
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  vi.stubEnv('MODEL_ID', 'test')
  vi.stubEnv('MODEL_API_KEY', '')
  const model = vi.fn<typeof fetch>().mockResolvedValueOnce(reply({ tool_calls: [{
    index: 0, id: 'lookup', type: 'function', function: { name: 'personal_memory', arguments: '{"keyword":"安静"}' },
  }] }, 'tool_calls')).mockResolvedValueOnce(reply({ content: '按新条件推荐' }, 'stop'))
  vi.stubGlobal('fetch', model)
  const agent = createAgent(services)
  const remember = async (text: string) => {
    const response = await app.request('/api/personal', jsonPost({ requestId: randomUUID(), action: 'memory', text }))
    expect(response.status).toBe(200)
  }
  try {
    await remember('我喜欢安静')
    if (location === 'tool only') {
      for (let i = 0; i < 16; i++) await remember('其他偏好' + i)
    }
    // Revoke after the tool has returned successfully, before Pi starts the next model call.
    services.chat.recordToolStep = (request, _id, step) => {
      if (step.name !== 'personal_memory' || step.status !== 'done') return
      services.personal.context({
        ...request, id: randomUUID(), conversationId: 'other',
        source: { ...request.source, id: randomUUID(), conversationId: 'other', text: '忘记安静', createdAt: Date.now() },
      })
    }
    const run: Run = {
      requester: alice, id: randomUUID(), scope: 'private', conversationId: 'room', history: [], audienceVersion: 1,
      agent: { kind: 'agent', id: 'agent:alice', ownerId: 'alice', name: 'Fio' },
      source: { id: randomUUID(), seq: 1, version: 1, sender: { kind: 'human', id: alice.id, name: alice.name },
        text: '推荐一家书店', createdAt: Date.now(), status: 'sent', conversationId: 'room', mentions: [] },
    }
    const publish = vi.fn()
    const signal = new AbortController().signal
    await expect(agent.respond(run, publish, signal)).rejects.toMatchObject({ status: 409 })
    expect(String(model.mock.calls[0][1]?.body).includes('我喜欢安静')).toBe(location === 'prompt')
    expect(db.prepare("SELECT 1 FROM personal_entries WHERE kind='memory' AND data LIKE '%安静%'").get()).toBeUndefined()
    expect(model).toHaveBeenCalledOnce()
    expect(publish).not.toHaveBeenCalled()
    const fresh = { ...run, id: randomUUID(), source: { ...run.source, id: randomUUID() } }
    await expect(agent.respond(fresh, publish, signal)).resolves.toBe('按新条件推荐')
    expect(String(model.mock.calls[1][1]?.body)).not.toContain('我喜欢安静')
  } finally {
    await agent.close()
    services.personal.close()
    db.close()
    directory.remove()
  }
})
