import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ChannelEdit, ChannelManager, NewApiChannel } from '../contracts/new-api.ts'
import { UserError } from '../contracts/server.ts'
import { publicUrl } from '../files/network.ts'
import { chatId } from '../model-gateway/discovery.ts'
import { Rejected, unavailable } from './client.ts'

const types = { openai: 1, anthropic: 14 }
const defaults = { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com' }
const secretPattern = /(?:\bsk-[a-z0-9_-]{12,}|\bbearer\s+|(?:api[_-]?key|token|password)\s*[:=])/i
const invalidAddress = () => new UserError('渠道地址须为公开的 HTTPS 服务地址，不能包含凭据或查询参数。')

function safeAddress(value: string) {
  if (!/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~-]+)*\/?$/i.test(value) ||
    /\/\.{1,2}(?:\/|$)/.test(value) || secretPattern.test(value)) return false
  try {
    const { hostname } = publicUrl(value)
    return !hostname.endsWith('.') && !hostname.endsWith('.svc') && !hostname.endsWith('.corp')
  } catch {
    return false
  }
}

// New API resolves the name itself when relaying. Check all answers here before provisioning it.
async function checkDestination(baseUrl: string) {
  const signal = AbortSignal.timeout(8000)
  try {
    const addresses = await Promise.race([
      lookup(new URL(baseUrl).hostname, { all: true }),
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    ])
    if (!addresses.length) throw invalidAddress()
    for (const { address, family } of addresses) publicUrl('https://' + (family === 6 ? '[' + address + ']' : address))
  } catch {
    throw invalidAddress()
  }
}

const name = z.string().trim().min(1).max(255).regex(/^[^\p{Cc}]+$/u).refine(value => !secretPattern.test(value))
const model = z.string().min(1).max(255).regex(/^[^\s,?#\\\p{Cc}]+$/u)
  .refine(value => Buffer.byteLength(value) <= 255 && !value.includes('://') && !secretPattern.test(value))

const destination = {
  provider: z.enum(['openai', 'anthropic']),
  baseUrl: z.string().trim().max(2048).refine(safeAddress).transform(value => value.replace(/\/$/, '')),
}
const key = z.string().min(1).max(4096).regex(/^[!-~]+$/)
export const upstreamQuery = z.union([
  z.strictObject({ id: z.int().positive(), revision: z.string().min(1).max(128) }),
  z.strictObject({ ...destination, apiKey: key }).refine(input => !input.baseUrl.includes(input.apiKey)),
])

export const channelEditSchema = z.strictObject({
  operationId: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}]+$/u),
  id: z.int().positive().optional(),
  revision: z.string().min(1).max(128).optional(),
  name,
  ...destination,
  models: z.array(model).min(1).max(1024).refine(values => new Set(values).size === values.length),
  enabled: z.boolean(),
  apiKey: key.optional(),
}).refine(input => input.id ? !!input.revision : !input.revision && !!input.apiKey)
  .refine(input => !input.apiKey || ![input.name, input.baseUrl, ...input.models].some(value => value.includes(input.apiKey!)))

// Only configuration participates in optimistic concurrency. Usage, health checks and balance are volatile.
const channel = z.object({
  id: z.int().positive(), type: z.int(), status: z.int(), name: z.string(), models: z.string(),
  base_url: z.string().nullable(), group: z.string(), channel_info: z.object({ is_multi_key: z.boolean() }),
  created_time: z.int(), tag: z.string().nullish(), remark: z.string().nullish(),
  priority: z.int().nullish(), weight: z.int().nullish(), auto_ban: z.int().nullish(),
  model_mapping: z.string().nullish(), status_code_mapping: z.string().nullish(), test_model: z.string().nullish(),
  openai_organization: z.string().nullish(), setting: z.string().nullish(), settings: z.string().nullish(),
  header_override: z.string().nullish(), param_override: z.string().nullish(), other: z.string().nullish(),
})
type Row = z.infer<typeof channel>
const page = z.object({ page: z.int().positive(), total: z.int().nonnegative(), items: z.array(channel) })
const envelope = z.object({ success: z.boolean(), data: z.unknown().optional() })
const conflict = () => new UserError('渠道已变更，请刷新后再编辑。', 409)
const uncertain = () => new UserError('渠道写入结果待核对，请刷新并在 New API 控制台确认。', 409)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Operation = { fingerprint: string; phase: string; expected: string }
const writes = new WeakMap<DatabaseSync, Promise<void>>()

export function createChannelManager(db: DatabaseSync, origin: string, token: string): ChannelManager {
  db.exec(`
    CREATE TABLE IF NOT EXISTS new_api_channel_operations (
      operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, channel_id INTEGER, phase TEXT NOT NULL, expected TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS new_api_channel_history ON new_api_channel_operations(channel_id);
  `)
  const latest = db.prepare(`SELECT operation FROM new_api_channel_operations
    WHERE channel_id=? ORDER BY rowid DESC LIMIT 1`)
  const record = db.prepare(`INSERT INTO new_api_channel_operations(operation, fingerprint, channel_id, phase, expected)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(operation) DO UPDATE SET
      channel_id=excluded.channel_id, phase=excluded.phase, expected=excluded.expected`)

  async function request(path: string, method = 'GET', body?: object) {
    if (!token.trim()) throw unavailable()
    const response = await fetch(origin + '/api/channel/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if ([400, 401, 403, 429].includes(response.status)) throw new Rejected(response.status)
    if (!response.ok) throw unavailable()
    const result = envelope.parse(await response.json())
    if (!result.success) throw new Rejected(response.status)
    return result.data
  }

  async function rows() {
    const result = new Map<number, Row>()
    let total: number | undefined
    for (let p = 1; ; p++) {
      const data = page.parse(await request('?p=' + p + '&page_size=100&id_sort=true'))
      total ??= data.total
      if (data.page !== p || data.total !== total) throw unavailable()
      for (const row of data.items) {
        if (result.has(row.id)) throw unavailable()
        result.set(row.id, row)
      }
      if (result.size === total) return [...result.values()]
      if (!data.items.length || result.size > total) throw unavailable()
    }
  }

  function present(row: Row): NewApiChannel {
    const provider = row.type === 1 ? 'openai' : row.type === 14 ? 'anthropic' : 'other'
    const base = row.base_url === '' && provider !== 'other' ? defaults[provider] : row.base_url
    const baseUrl = base && safeAddress(base) && !base.includes(token) ? base.replace(/\/$/, '') : ''
    const configured = row.models.split(',').map(value => value.trim()).filter(Boolean)
    const models = configured.filter(value => model.safeParse(value).success && !value.includes(token))
    const safeName = name.safeParse(row.name).success && !row.name.includes(token)
    const editable = provider !== 'other' && row.group === 'default' && !row.channel_info.is_multi_key &&
      [1, 2].includes(row.status) && !!baseUrl && safeName && models.length === configured.length
    // The gateway never returns keys. Include the local write generation so even key-only edits invalidate stale forms.
    const revision = digest([row, latest.get(row.id)?.operation])
    return { id: row.id, name: safeName ? row.name : '渠道 #' + row.id, provider, baseUrl, models,
      enabled: row.status === 1, editable, revision }
  }

  async function detail(id: number) {
    const row = channel.parse(await request(String(id)))
    if (row.id !== id) throw unavailable()
    return row
  }

  async function apply(input: ChannelEdit, authorize: () => void) {
    if (db.isTransaction || !token.trim()) throw unavailable()
    const operation = digest([origin, input.operationId])
    const fingerprint = digest(input)
    let previous = db.prepare('SELECT fingerprint, phase, expected FROM new_api_channel_operations WHERE operation=?')
      .get(operation) as Operation | undefined
    if (previous && previous.fingerprint !== fingerprint) throw new UserError('操作编号已用于其他渠道配置。', 409)
    if (previous?.phase === 'done') return
    if (previous?.phase === 'unknown') throw uncertain()

    async function write(phase: string, expected: string, path: string, method: string, body: object) {
      authorize()
      record.run(operation, fingerprint, input.id ?? null, phase, expected)
      try {
        const data = await request(path, method, body)
        previous = { fingerprint, phase, expected }
        return data
      } catch (error) {
        if (!(error instanceof Rejected)) throw uncertain()
        if (previous) record.run(operation, fingerprint, input.id ?? null, previous.phase, previous.expected)
        else db.prepare('DELETE FROM new_api_channel_operations WHERE operation=?').run(operation)
        throw error
      }
    }

    const { id, provider, baseUrl, apiKey, enabled } = input
    const fields = { name: input.name, models: input.models.join(',') }
    const destination = { type: types[provider], base_url: baseUrl }
    if (!id) {
      // rc.53 has no idempotency key. A random remark identifies exactly this POST after a lost response.
      if (previous) {
        const marker = previous.expected
        const matches = (await rows()).filter(row => row.remark === marker)
        if (matches.length !== 1) throw uncertain()
        record.run(operation, fingerprint, matches[0].id, 'done', '')
        return
      }
      await checkDestination(baseUrl)
      const remark = 'Value Brand ' + randomUUID()
      const data = await write('creating', remark, '', 'POST', {
        mode: 'single', channel: { ...fields, ...destination, key: apiKey, status: enabled ? 1 : 2, group: 'default', remark },
      })
      const created = z.object({ id: z.int().positive() }).safeParse(data)
      if (!created.success) throw uncertain()
      record.run(operation, fingerprint, created.data.id, 'done', '')
      return
    }

    if (enabled || apiKey) await checkDestination(baseUrl)
    let row = await detail(id)
    const current = present(row)
    if (!current.editable) throw new UserError('此渠道须在 New API 控制台编辑。', 409)
    if (previous) {
      if (latest.get(id)?.operation !== operation || digest(row) !== previous.expected) throw conflict()
    } else if (current.revision !== input.revision) throw conflict()
    const moved = current.provider !== provider || current.baseUrl !== baseUrl
    if (moved && !apiKey) throw new UserError('更改渠道地址或协议时须重新输入上游密钥。')
    if (moved && [row.header_override, row.param_override].some(value => value && value !== '{}')) {
      throw new UserError('此渠道有自定义请求参数或请求头，请在 New API 控制台更改地址或协议。')
    }

    async function status(value: number) {
      const expected = digest({ ...row, status: value })
      await write(value === 1 ? 'enabled' : 'paused', expected, id + '/status', 'POST', { status: value })
      row = await detail(row.id)
      if (digest(row) !== expected) throw uncertain()
    }

    // rc.53 commits keys before routing fields. Pause before a move so a new key cannot reach the former upstream.
    if (current.enabled && (!enabled || moved)) await status(2)
    if (previous?.phase !== 'updated' && previous?.phase !== 'enabled' &&
      (apiKey || moved || fields.name !== row.name || fields.models !== row.models)) {
      const patch = { ...fields, ...(moved && destination) }
      const expected = digest({ ...row, ...patch })
      // A key-only update leaves no public evidence when its response goes missing.
      const phase = expected === digest(row) ? 'unknown' : 'updated'
      await write(phase, expected, '', 'PUT', { id, ...patch, ...(apiKey && { key: apiKey }) })
      if (phase === 'unknown') record.run(operation, fingerprint, id, 'updated', expected)
      row = await detail(id)
      if (digest(row) !== expected) throw uncertain()
    }
    if (enabled && row.status !== 1) await status(1)
    record.run(operation, fingerprint, id, 'done', '')
  }

  return {
    async upstreamModels(query, authorize) {
      const input = upstreamQuery.parse(query)
      try {
        let data: unknown
        if ('id' in input) {
          const current = present(await detail(input.id))
          if (!current.editable || current.revision !== input.revision) throw conflict()
          await checkDestination(current.baseUrl)
          authorize()
          data = await request('fetch_models/' + input.id)
        } else {
          await checkDestination(input.baseUrl)
          authorize()
          data = await request('fetch_models', 'POST', { type: types[input.provider], base_url: input.baseUrl, key: input.apiKey })
        }
        const ids = z.array(z.string()).max(10000).parse(data).filter(id => chatId(id) && model.safeParse(id).success &&
          !id.includes(token) && !('apiKey' in input && id.includes(input.apiKey)))
        return [...new Set(ids)].sort().slice(0, 1024)
      } catch (error) {
        throw error instanceof UserError ? error : unavailable()
      }
    },
    async list() {
      try {
        return (await rows()).map(present)
      } catch (error) {
        throw error instanceof UserError ? error : unavailable()
      }
    },
    async save(value, authorize) {
      const parsed = channelEditSchema.safeParse(value)
      if (!parsed.success) throw new UserError('渠道配置无效，请检查地址、模型和密钥。')
      const pending = writes.get(db) ?? Promise.resolve()
      const result = pending.catch(() => {}).then(() => apply(parsed.data, authorize))
      writes.set(db, result)
      try {
        await result
      } catch (error) {
        throw error instanceof UserError ? error : unavailable()
      } finally {
        if (writes.get(db) === result) writes.delete(db)
      }
    },
  }
}
