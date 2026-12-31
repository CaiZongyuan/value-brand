import { serve } from '@hono/node-server'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { useLocalPi } from './local-pi.ts'

if (existsSync('.env')) process.loadEnvFile('.env')
process.env.NODE_ENV ??= process.argv.includes('--dev') ? 'development' : 'production'
if (process.argv.includes('--pi')) useLocalPi()
const port = Number(process.env.PORT || 4310)
const hostname = process.env.HOST || '127.0.0.1'
const { product } = await import('../../products/config.ts')
const { createApplication } = await import('./application.ts')
const runtime = await createApplication(resolve(process.env.DATA_DIR || '.data'))
const server = serve({ fetch: runtime.app.fetch, port, hostname }, () =>
  console.log(`${product.name} http://${hostname}:${port}`),
)
let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  server.close()
  await runtime.close()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
