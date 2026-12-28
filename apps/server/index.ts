import { mkdtempSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

// Hono CLI owns a disposable database for the duration of a batch.
process.env.NODE_ENV = 'development'
if (!process.env.MODEL_ID && !process.env.MODEL_CATALOG && !process.env.MODEL_GATEWAY) {
  process.env.MODEL_PROVIDER = 'development'
}
process.env.BETTER_AUTH_SECRET = randomBytes(40).toString('hex')
process.env.BETTER_AUTH_URL = 'http://localhost'
process.env.CENTRIFUGO_TOKEN_SECRET = randomBytes(40).toString('hex')
process.env.CENTRIFUGO_API_KEY = randomBytes(40).toString('hex')
const base = resolve('.cache', 'hono')
mkdirSync(base, { recursive: true })
const { createApplication } = await import('./application.ts')
const { app } = await createApplication(mkdtempSync(resolve(base, 'batch-')), false)
export default app
