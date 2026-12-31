import { serve } from '@hono/node-server'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { useLocalPi } from './local-pi.ts'

if (existsSync('.env')) process.loadEnvFile('.env')
process.env.NODE_ENV ??= process.argv.includes('--dev') ? 'development' : 'production'
if (process.argv.includes('--pi')) useLocalPi()
const privateWorker = process.argv.includes('--private')
const port = privateWorker ? 0 : Number(process.env.PORT || 4310)
const hostname = privateWorker ? '127.0.0.1' : process.env.HOST || '127.0.0.1'
const { product } = await import('../../products/config.ts')
const { createApplication } = await import('./application.ts')
const runtime = await createApplication(resolve(process.env.DATA_DIR || '.data'), true, privateWorker)
const server = serve({ fetch: runtime.app.fetch, port, hostname }, address => {
  if (privateWorker) console.log('FIOLY_WORKER_PORT=' + address.port)
  else console.log(`${product.name} http://${hostname}:${address.port}`)
})
let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  if (privateWorker) process.stdin.pause()
  server.close()
  await runtime.close()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
if (privateWorker) {
  process.stdin.once('end', shutdown)
  process.stdin.resume()
}
