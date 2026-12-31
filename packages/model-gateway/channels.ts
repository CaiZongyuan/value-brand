import { createCipheriv, createDecipheriv, hash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { DirectChannel, DirectSettings } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import { UserError, type App, type Services } from '../contracts/server.ts'
import { publicUrl } from '../files/network.ts'
import { endpoint, loadCatalog, type Catalog } from './catalog.ts'
import { chatId } from './discovery.ts'

const price = z.number().nonnegative().max(1_000_000)
const cost = z.strictObject({ input: price, output: price, requestUsd: price.optional(),
  cacheRead: price.optional(), cacheWrite: price.optional() })
const secret = /(?:\bsk-[a-z0-9_-]{12,}|\bbearer\s+|(?:api[_-]?key|token|password)\s*[:=])/i
const query = z.strictObject({
  id: z.uuid(), version: z.int().nonnegative(),
  api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']),
  baseUrl: z.string().trim().max(1024),
  apiKey: z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).optional(),
})
const channelEdit = query.extend({
  name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u),
  enabled: z.boolean(),
  models: z.array(z.strictObject({ id: z.string().trim().min(1).max(180).regex(/^[^\s,?#\\\p{Cc}]+$/u),
    cost: cost.optional() })).min(1).max(256),
}).refine(({ models }) => new Set(models.map(model => model.id)).size === models.length)
const preferred = z.strictObject({ version: z.int().nonnegative(), model: z.string().min(1).max(256) })
const conflict = () => new UserError('渠道配置已变更，请刷新后重试。', 409)
const invalid = () => new UserError('请核对渠道名称、模型、价格和服务地址。')

function destination(api: DirectChannel['api'], value: string) {
  if (!URL.canParse(value) || /[?#\\]/.test(value)) throw invalid()
  const url = new URL(value)
  if (url.username || url.password) throw invalid()
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!local) {
    if (url.protocol !== 'https:') throw invalid()
    publicUrl(value)
  }
  return endpoint(api === 'anthropic-messages', value)
}

async function discover(api: DirectChannel['api'], baseUrl: string, apiKey: string) {
  const anthropic = api === 'anthropic-messages'
  const headers = new Headers()
  if (anthropic) {
    headers.set('x-api-key', apiKey)
    headers.set('anthropic-version', '2023-06-01')
  } else headers.set('authorization', 'Bearer ' + apiKey)
  try {
    const response = await fetch(baseUrl + (anthropic ? '/v1/models' : '/models'), {
      headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok || !response.body) throw invalid()
    const chunks: Buffer[] = []
    let size = 0
    const reader = response.body.getReader()
    while (true) {
      const { value: chunk, done } = await reader.read()
      if (done) break
      size += chunk.length
      if (size > 1024 * 1024) {
        await reader.cancel()
        throw invalid()
      }
      chunks.push(Buffer.from(chunk))
    }
    const { data } = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(Buffer.concat(chunks).toString()))
    return [...new Set(data.map(model => model.id).filter(id => id.length <= 180 && chatId(id) &&
      !secret.test(id) && !id.includes(apiKey)))].sort()
  } catch {
    throw new UserError('未能读取上游模型，请核对渠道地址和密钥，也可手动填写模型名称。', 502)
  }
}

// The database contains only authenticated ciphertext. Back up this instance key with the data directory.
function channelKey(dir: string | undefined, create: boolean) {
  if (!dir) throw new UserError('缺少实例数据目录，无法保存渠道密钥。', 503)
  const file = join(dir, 'model-channels.key')
  if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 })
  return readFileSync(file)
}

function binding({ id, api, baseUrl }: DirectChannel) {
  return Buffer.from(JSON.stringify([id, api, baseUrl]))
}

function seal(channel: DirectChannel, key: Buffer, credential: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(binding(channel))
  return Buffer.concat([iv, cipher.update(credential, 'utf8'), cipher.final(), cipher.getAuthTag()])
}

function open(channel: DirectChannel, key: Buffer, data: Uint8Array) {
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  cipher.setAAD(binding(channel))
  cipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8')
}

export function directChannels(db: DatabaseSync, dir: string | undefined, base: Catalog) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_direct_channels(id TEXT PRIMARY KEY, config TEXT NOT NULL, credential BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_direct_settings(id INTEGER PRIMARY KEY, version INTEGER NOT NULL, preferred TEXT);
    INSERT OR IGNORE INTO agent_direct_settings VALUES(1,0,NULL)`)

  function load() {
    const row = db.prepare('SELECT version,preferred FROM agent_direct_settings WHERE id=1').get()!
    const channels: DirectChannel[] = []
    const channelKeys = new Map<string, string>()
    const models = [...base.models]
    const rows = db.prepare('SELECT config,credential FROM agent_direct_channels ORDER BY rowid').all()
    for (const item of rows) {
      const channel: DirectChannel = JSON.parse(String(item.config))
      channels.push(channel)
      if (!channel.enabled) continue
      const key = open(channel, channelKey(dir, false), item.credential as Uint8Array)
      channelKeys.set(channel.id, key)
      const entries = channel.models.map(model => ({ ...model, baseUrl: channel.baseUrl, api: channel.api }))
      const parsed = loadCatalog({ MODEL_GATEWAY: 'direct', MODEL_CATALOG: JSON.stringify(entries) })
      for (const model of parsed.models) {
        const id = 'direct:' + hash('sha256', JSON.stringify([channel.id, model.id]), 'base64url')
        models.push({ ...model, id, label: channel.name + ' · ' + model.id, upstream: model.id,
          channelId: channel.id, channelName: channel.name, channelVersion: channel.version })
      }
    }
    if (new Set(models.map(model => model.id)).size !== models.length) throw invalid()
    const index = models.findIndex(model => model.id === row.preferred)
    if (index > 0) models.unshift(...models.splice(index, 1))
    const settings: DirectSettings = { channels, version: Number(row.version), defaultModel: models[0]?.id ?? null }
    return { settings, catalog: { ...base, models, channelKeys } }
  }

  let current = load()
  function update(write: () => void, services: Pick<Services, 'users' | 'notify'>) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const locked = db.prepare('UPDATE agent_direct_settings SET version=version+1 WHERE id=1 AND version=?')
        .run(current.settings.version)
      if (!locked.changes) throw conflict()
      write()
      const next = load()
      for (const user of services.users()) services.notify(user.id, 'agent', 'settings')
      db.exec('COMMIT')
      current = next
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function mount(app: App, services: Pick<Services, 'users' | 'notify'>, admin: (user: User) => void,
    replace: (catalog: Catalog) => void) {
    app.post('/api/admin/model-channels/models', async c => {
      const actor = c.get('user')
      admin(actor)
      const input = query.safeParse(await c.req.json())
      if (!input.success) throw invalid()
      admin(actor)
      const { id, version, api, apiKey } = input.data
      const saved = current.settings.channels.find(row => row.id === id)
      const baseUrl = destination(api, input.data.baseUrl)
      if ((saved?.version ?? 0) !== version) throw conflict()
      const key = apiKey ?? (saved?.api === api && saved.baseUrl === baseUrl && current.catalog.channelKeys.get(id))
      if (!key || baseUrl.includes(key)) throw new UserError('请先输入该渠道的密钥。')
      const models = await discover(api, baseUrl, key)
      admin(actor)
      if (saved?.version !== current.settings.channels.find(row => row.id === id)?.version) throw conflict()
      return c.json({ models })
    })
    app.post('/api/admin/model-channels', async c => {
      const actor = c.get('user')
      admin(actor)
      const input = channelEdit.safeParse(await c.req.json())
      if (!input.success) throw invalid()
      admin(actor)
      const { apiKey, ...channel } = input.data
      const previous = current.settings.channels.find(row => row.id === channel.id)
      if ((previous?.version ?? 0) !== channel.version) throw conflict()
      channel.baseUrl = destination(channel.api, channel.baseUrl)
      if (!apiKey && (!previous || previous.api !== channel.api || previous.baseUrl !== channel.baseUrl)) {
        throw new UserError('新增渠道或更改地址、协议时须重新输入密钥。')
      }
      if (current.settings.channels.some(row => row.id !== channel.id && row.name === channel.name)) throw invalid()
      const fields = [channel.name, channel.baseUrl, ...channel.models.map(model => model.id)]
      const oldKey = current.catalog.channelKeys.get(channel.id)
      if (fields.some(field => secret.test(field) || field.includes('://') && field !== channel.baseUrl ||
        [apiKey, oldKey, base.apiKey].some(key => key && field.includes(key)))) throw invalid()
      channel.version++
      update(() => {
        const config = JSON.stringify(channel)
        if (apiKey) {
          const credential = seal(channel, channelKey(dir, !current.settings.channels.length), apiKey)
          db.prepare(`INSERT INTO agent_direct_channels(id,config,credential) VALUES(?,?,?)
            ON CONFLICT(id) DO UPDATE SET config=excluded.config,credential=excluded.credential`)
            .run(channel.id, config, credential)
        } else db.prepare('UPDATE agent_direct_channels SET config=? WHERE id=?').run(config, channel.id)
      }, services)
      replace(current.catalog)
      return c.json(current.settings)
    })
    app.post('/api/admin/model-channels/default', async c => {
      const actor = c.get('user')
      admin(actor)
      const input = preferred.safeParse(await c.req.json())
      if (!input.success) throw invalid()
      admin(actor)
      const { model, version } = input.data
      if (version !== current.settings.version || !current.catalog.models.some(item => item.id === model)) throw conflict()
      update(() => { db.prepare('UPDATE agent_direct_settings SET preferred=? WHERE id=1').run(model) }, services)
      replace(current.catalog)
      return c.json(current.settings)
    })
  }
  return { mount, get catalog() { return current.catalog }, get settings() { return current.settings } }
}
