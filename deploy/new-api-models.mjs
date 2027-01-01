// Runs inside the app container. Only the two catalog lines go to stdout.
const VALID_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])

const gateway = process.env.NEW_API_URL?.trim() || 'http://new-api:3000'
if (process.env.MODEL_GATEWAY !== 'new-api' || gateway.replace(/[/]+$/, '') !== 'http://new-api:3000') {
  throw new Error('Model discovery requires the built-in New API service.')
}
const response = await fetch('http://new-api:3000/api/pricing', {
  signal: AbortSignal.timeout(12000), redirect: 'error',
})
if (!response.ok) throw new Error('New API pricing returned HTTP ' + response.status)
const { success, data } = await response.json()
if (!success || !Array.isArray(data)) throw new Error('Cannot read the New API catalog.')

const models = new Map()
// A generic OpenAI channel can advertise "openai" even for embedding and image endpoints.
const nonChat = /(^|[-._/])(embeddings?|rerank(?:er)?|whisper|tts|dall-e|images?|moderation|transcribe|sora|realtime)([-._/]|$)/i
for (const row of data) {
  const id = row.model_name
  if (typeof id !== 'string' || !Array.isArray(row.enable_groups) || !Array.isArray(row.supported_endpoint_types)) continue
  if (nonChat.test(id)) continue
  if (!row.enable_groups.some(group => group === 'default' || group === 'all')) continue
  const formats = row.supported_endpoint_types
  if (formats.includes('openai')) models.set(id, 'openai-completions')
  else if (formats.includes('anthropic')) models.set(id, 'anthropic-messages')
  else if (formats.includes('openai-response')) models.set(id, 'openai-responses')
}
if (!models.size) {
  console.error('No chat models in the default group. Configure channels and pricing in New API first.')
  process.exit(0)
}
const existing = JSON.parse(process.env.MODEL_CATALOG || '[]')
const byId = new Map(existing.map(model => [model.id, model]))
const catalog = [...models.keys()].sort().map(id => byId.get(id) ?? { id, api: models.get(id) })
const preferred = process.argv[2] || process.env.MODEL_ID || catalog[0].id
if (!models.has(preferred)) throw new Error('Specify an available default model after sync-models.')
const next = { MODEL_ID: preferred, MODEL_CATALOG: JSON.stringify(catalog) }
const validCount = catalog.filter(m => typeof m?.id === 'string' && m.id.length > 0 && VALID_APIS.has(m.api)).length
if (validCount !== catalog.length) throw new Error('Some models have invalid capabilities.')
console.error('Available models:', validCount, 'Default:', preferred)
console.log('MODEL_ID=' + next.MODEL_ID)
console.log('MODEL_CATALOG=' + next.MODEL_CATALOG)
