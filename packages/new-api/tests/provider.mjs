// Disposable OpenAI-compatible upstream for the Compose probe.
import { createServer } from 'node:http'

// Return a marker only when New API relays the exact fixture bytes.
function mediaMarker(content) {
  if (!Array.isArray(content)) return
  const image = content.find(part => part.type === 'image_url')?.image_url?.url
  const pdf = content.find(part => part.type === 'file')?.file?.file_data
  if (image === 'data:image/png;base64,' + process.env.PROBE_PNG) return 'verified-png'
  if (pdf === 'data:application/pdf;base64,' + process.env.PROBE_PDF) return 'verified-pdf'
}

createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  const data = JSON.parse(body)
  const { role, content: prompt } = data.messages.at(-1)
  if (prompt === '429' || prompt === '503') {
    response.writeHead(Number(prompt), { 'Content-Type': 'application/json' })
    return response.end(JSON.stringify({ error: { message: 'Test failure', type: 'test_error' } }))
  }
  const base = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: data.model }
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
  if (!data.stream) {
    const content = mediaMarker(prompt)
    response.writeHead(content ? 200 : 400, { 'Content-Type': 'application/json' })
    if (!content) return response.end(JSON.stringify({ error: { message: 'Missing attachment', type: 'test_error' } }))
    return response.end(JSON.stringify({ ...base, object: 'chat.completion', usage,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }))
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function emit(choices, extra = {}) {
    response.write('data: ' + JSON.stringify({ ...base, choices, ...extra }) + '\n\n')
  }
  const text = Array.isArray(prompt) ? prompt.map(part => part.text).join('') : prompt
  const file = role === 'user' && text?.match(/"attachments":\[\{"id":"([a-f0-9-]+)"/)
  const delta = { role: 'assistant' }
  if (file) {
    delta.tool_calls = [{ index: 0, id: 'call_attachment', type: 'function',
      function: { name: 'read_attachment', arguments: JSON.stringify({ id: file[1] }) } }]
  } else {
    delta.content = role === 'tool' ? text.match(/verified-(png|pdf)/)?.[0] ?? 'missing tool result' : 'ok'
  }
  emit([{ index: 0, delta, finish_reason: null }])
  if (prompt === 'cancel') await new Promise(resolve => setTimeout(resolve, 500))
  emit([{ index: 0, delta: {}, finish_reason: file ? 'tool_calls' : 'stop' }])
  emit([], { usage })
  response.end('data: [DONE]\n\n')
}).listen(3001)
