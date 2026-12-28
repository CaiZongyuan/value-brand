import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'
import type { Conversation, Message } from '../packages/contracts/index.ts'

const { values } = parseArgs({
  options: {
    samples: { type: 'string', default: '8' },
    pi: { type: 'boolean' },
    desktop: { type: 'boolean' },
  },
})
const samples = Number(values.samples)
if (!Number.isInteger(samples) || samples < 1 || samples > 100) throw new Error('Choose 1–100 samples.')
const ms = () => performance.now()
const round = (n: number) => Math.round(n * 100) / 100
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number) => round(sorted[Math.ceil(sorted.length * p) - 1])
  return sorted.length ? { n: sorted.length, p50: at(0.5), p95: at(0.95) } : null
}

function bundle() {
  const root = resolve('apps/web/dist')
  const html = readFileSync(join(root, 'index.html'), 'utf8')
  const files = readdirSync(join(root, 'assets')).filter(
    (name) => name.endsWith('.js') || name.endsWith('.css'),
  )
  const chunks = files.map((name) => {
    const data = readFileSync(join(root, 'assets', name))
    return { name, gzip: gzipSync(data).length, initial: html.includes('assets/' + name) }
  })
  const sum = (items: typeof chunks) => items.reduce((n, item) => n + item.gzip, 0)
  return {
    initialGzipBytes: sum(chunks.filter((c) => c.initial)),
    allGzipBytes: sum(chunks),
    chunks: chunks.length,
  }
}

async function desktop(profile: string) {
  const { _electron } = await import('playwright-core')
  const { default: executablePath } = await import('electron')
  if (typeof executablePath !== 'string') throw new Error('Run this benchmark with Node.js.')
  const env: Record<string, string> = {
    VITE_SERVER_URL: 'http://127.0.0.1:4310',
    VALUE_BRAND_WEB_DIST: resolve('apps/web/dist'),
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (value && key !== 'ELECTRON_RUN_AS_NODE' && !(key in env)) env[key] = value
  }
  const started = ms()
  const app = await _electron.launch({
    executablePath,
    args: ['--user-data-dir=' + profile, 'apps/desktop/main.cjs'],
    env,
  })
  try {
    const page = await app.firstWindow()
    await page.locator('.vb-login input[name=email]').waitFor({ timeout: 15000 })
    const visibleMs = ms() - started
    await page.waitForFunction(
      () => performance.getEntriesByName('first-contentful-paint').length > 0,
      undefined,
      { timeout: 5000 },
    )
    const fcp = await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0].startTime)
    return { launchToEmailMs: round(visibleMs), rendererFcpMs: round(fcp) }
  } finally {
    await app.close()
  }
}

const footprint = bundle()
const directory = mkdtempSync(join(tmpdir(), 'vivian-bench-'))
async function benchmark() {
  // An isolated development account and database keep samples out of real conversations.
  Object.assign(process.env, {
    NODE_ENV: 'development',
    BETTER_AUTH_SECRET: randomBytes(40).toString('hex'),
    BETTER_AUTH_URL: 'http://localhost',
    MODEL_GATEWAY: values.pi ? 'direct' : 'mock',
    MODEL_PROVIDER: 'development',
    MODEL_ID: '',
  })
  for (const key of [
    'MODEL_CATALOG',
    'MCP_URL',
    'MCP_TOKEN',
    'CENTRIFUGO_API_KEY',
    'CENTRIFUGO_TOKEN_SECRET',
  ])
    delete process.env[key]
  if (values.pi) (await import('../apps/server/local-pi.ts')).useLocalPi()
  const started = ms()
  const { createApplication } = await import('../apps/server/application.ts')
  const { app, services, close } = await createApplication(directory, false)
  const bootMs = ms() - started
  const rss = () => round(process.memoryUsage.rss() / 1048576)
  const initialRssMiB = rss()
  let token = ''
  async function request<T>(path: string, body?: object) {
    const headers = new Headers({ 'Content-Type': 'application/json', Origin: 'http://localhost' })
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const res = await app.request('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(path + ' HTTP ' + res.status)
    return (await res.json()) as T
  }
  const rooms: number[] = [],
    first: number[] = [],
    run: number[] = [],
    tool: number[] = []
  try {
    token = (await request<{ token: string }>('login', { email: 'user1@example.test', password: '123qwe' }))
      .token
    const main = (await request<Conversation[]>('conversations')).find((c) => c.kind === 'main')!
    const path = 'conversations/' + encodeURIComponent(main.id) + '/messages'
    const respond = services.respond
    services.respond = async (request, publish, signal) => {
      const contacts = services.chat.context?.(request).tools.find((spec) => spec.name === 'list_contacts')
      if (!contacts) throw new Error('Missing contacts tool')
      const beforeTool = ms()
      await contacts.execute({}, signal)
      tool.push(ms() - beforeTool)
      const start = ms()
      let visible = false
      const text = await respond(
        request,
        (part) => {
          if (!visible && part.trim()) {
            first.push(ms() - start)
            visible = true
          }
          publish(part)
        },
        signal,
      )
      run.push(ms() - start)
      return text
    }
    for (let i = 0; i < samples; i++) {
      const before = ms()
      await request('conversations')
      rooms.push(ms() - before)
      const sent = await request<Message>(path, { text: '只回复 OK', clientMessageId: crypto.randomUUID() })
      const limit = ms() + 185000
      while (true) {
        const reply = (await request<Message[]>(path + '?after=' + sent.seq)).find(
          (row) => row.replyTo === sent.id,
        )
        if (reply?.status === 'sent') break
        if ((reply && reply.status !== 'streaming') || ms() > limit)
          throw new Error('Benchmark run failed: ' + (reply?.text ?? 'timeout'))
        await delay(values.pi ? 150 : 30)
      }
    }
    return {
      node: process.version,
      platform: process.platform,
      provider: values.pi ? process.env.MODEL_ID : 'mock',
      bootMs: round(bootMs),
      initialRssMiB,
      finalRssMiB: rss(),
      conversationsMs: distribution(rooms),
      contactsToolMs: distribution(tool),
      firstVisibleTextMs: distribution(first),
      completedMs: distribution(run),
    }
  } finally {
    await close()
  }
}
try {
  const server = await benchmark()
  const client = values.desktop ? await desktop(join(directory, 'electron')) : undefined
  console.log(JSON.stringify({ footprint, server, client }, null, 2))
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
}
