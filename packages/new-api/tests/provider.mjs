// Disposable OpenAI-compatible upstream for the Compose probe.
import { createServer } from 'node:http'

createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  const data = JSON.parse(body)
  const prompt = data.messages.at(-1).content
  if (prompt === '429' || prompt === '503') {
    response.writeHead(Number(prompt), { 'Content-Type': 'application/json' })
    return response.end(JSON.stringify({ error: { message: 'Test failure', type: 'test_error' } }))
  }
  const base = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: data.model }
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function emit(choices, extra = {}) {
    response.write('data: ' + JSON.stringify({ ...base, choices, ...extra }) + '\n\n')
  }
  emit([{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }])
  if (prompt === 'cancel') await new Promise(resolve => setTimeout(resolve, 500))
  emit([{ index: 0, delta: {}, finish_reason: 'stop' }])
  emit([], { usage })
  response.end('data: [DONE]\n\n')
}).listen(3001)
