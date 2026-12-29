import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelEdit } from '../../contracts/new-api.ts'
import { UserError } from '../../contracts/server.ts'
import { channelEditSchema, createChannelManager } from '../channels.ts'

const lookup = vi.hoisted(() => vi.fn())
vi.mock('node:dns/promises', () => ({ lookup }))
const origin = 'https://gateway.example.org/proxy'
const token = 'channel-pat'
const upstream = 'https://provider.example.org'
const secret = 'private-upstream-secret'
const input: ChannelEdit = {
  operationId: 'new', name: 'Primary', models: ['gpt-4o'], provider: 'openai', baseUrl: upstream,
  enabled: true, apiKey: secret,
}
const fixture = {
  id: 7, name: input.name, type: 1, group: 'default', status: 1, base_url: upstream, models: 'gpt-4o',
  channel_info: { is_multi_key: false }, created_time: 100, key: secret, setting: secret,
  weight: 42, remark: 'original', used_quota: 0,
}
const authorize = () => {}
let db: DatabaseSync
const manager = () => createChannelManager(db, origin, token)
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  lookup.mockReset().mockResolvedValue([{ family: 4, address: '93.184.216.34' }])
})
afterEach(() => {
  db.close()
  vi.unstubAllGlobals()
})

function remote(rows = [{ ...fixture }]) {
  const state = { rows, fault: '', writes: [] as object[] }
  const network = vi.fn(async (url: string, options: RequestInit) => {
    const prefix = origin + '/api/channel/'
    if (!url.startsWith(prefix) || options.redirect !== 'error' || !options.signal ||
      new Headers(options.headers).get('authorization') !== 'Bearer ' + token) throw new Error('Invalid request')
    const path = url.slice(prefix.length)
    const success = (data: unknown) => Response.json({ success: true, data })
    if (state.fault === 'error') return Response.json({ success: false, message: token + secret })
    if (state.fault === 'offline' || (state.fault === 'readback' && state.writes.length)) throw new Error(token + secret)
    if (options.method === 'GET') {
      if (!path.startsWith('?')) return success(rows.find(row => row.id === Number(path)))
      const page = Number(new URL(url).searchParams.get('p'))
      const offset = state.fault === 'repeat' ? 0 : (page - 1) * 2
      return success({ page, total: rows.length, items: rows.slice(offset, offset + 2) })
    }
    const body = JSON.parse(String(options.body))
    state.writes.push(body)
    if (state.fault === 'busy') return new Response(secret, { status: 429 })
    if (state.fault === 'lost') throw new Error(secret)
    let result: unknown
    if (options.method === 'POST' && path === '') {
      if (body.mode !== 'single') throw new Error('Invalid mode')
      const row = { ...fixture, ...body.channel, id: rows.length + 1 }
      rows.push(row)
      result = { id: row.id }
    } else if (options.method === 'POST' && path === '7/status') {
      rows[0].status = body.status
      result = true
    } else if (options.method === 'PUT' && !path && body.id === 7 && !('status' in body)) {
      result = Object.assign(rows[0], body)
    } else throw new Error('Unexpected request')
    if (state.fault === options.method) throw new Error(secret)
    return success(result)
  })
  vi.stubGlobal('fetch', network)
  return { state, network }
}

async function edit(changes: Partial<ChannelEdit> = {}): Promise<ChannelEdit> {
  const [row] = await manager().list()
  return { ...input, id: row.id, revision: row.revision, operationId: 'edit', apiKey: undefined, ...changes }
}

it('reads all pages, expands default destinations and exposes only safe fields', async () => {
  const { state } = remote([
    { ...fixture, base_url: '' },
    { ...fixture, id: 8, type: 14, status: 2, base_url: '' },
    { ...fixture, id: 9, type: 3 },
    { ...fixture, id: 10, group: 'default,other' },
    { ...fixture, id: 11, channel_info: { is_multi_key: true } },
    { ...fixture, id: 12, status: 3 },
    { ...fixture, id: 13, base_url: upstream + '?key=' + secret },
  ])
  const rows = await manager().list()
  expect(rows).toHaveLength(7)
  expect(rows[0]).toMatchObject({ editable: true, provider: 'openai', baseUrl: 'https://api.openai.com' })
  expect(rows[1]).toMatchObject({ editable: true, provider: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: false })
  expect(rows[2].provider).toBe('other')
  expect(rows.slice(2).every(row => !row.editable)).toBe(true)
  expect(JSON.stringify(rows)).not.toContain(secret)
  for (const row of rows.slice(2)) {
    const update = await edit({ id: row.id, revision: row.revision, name: 'Reject' })
    await expect(manager().save(update, authorize)).rejects.toMatchObject({ status: 409 })
  }
  expect(state.writes).toHaveLength(0)
  state.fault = 'repeat'
  await expect(manager().list()).rejects.toMatchObject({ status: 503 })
})

it('rejects invalid destinations, mixed DNS answers, credential echoes and malformed payloads', async () => {
  const { network } = remote()
  for (const baseUrl of [
    'http://provider.example.org', 'https://new-api', 'https://localhost', 'https://a.localhost',
    'https://10.0.0.1', 'https://127.1', 'https://0x7f000001', 'https://169.254.169.254',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://internal.local', 'https://a.internal',
    'https://user:password@host.example.org', upstream + ':3000', upstream + '?token=x', upstream + '#x',
    upstream + '/..', upstream + '/%2f', upstream + '/sk-abcdefghijklmno',
  ]) expect(channelEditSchema.safeParse({ ...input, baseUrl }).success).toBe(false)
  for (const changes of [
    { id: 1 }, { revision: 'x' }, { apiKey: undefined }, { apiKey: ' ' }, { apiKey: 'one\ntwo' },
    { name: secret }, { models: [secret] }, { models: ['m,m'] }, { models: [] }, { models: ['m', 'm'] },
    { group: 'other' }, { models: ['m?query'] },
  ]) expect(channelEditSchema.safeParse({ ...input, ...changes }).success).toBe(false)
  lookup.mockResolvedValueOnce([{ family: 4, address: '8.8.8.8' }, { family: 6, address: 'fd00::1' }])
  await expect(manager().save(input, authorize)).rejects.toMatchObject({ status: 400 })
  expect(network).not.toHaveBeenCalled()
})

it('serializes replay across managers, confirms a torn creation and stores no credential in SQLite', async () => {
  const { state } = remote([])
  state.fault = 'POST'
  await expect(manager().save(input, authorize)).rejects.toThrow('待核对')
  state.fault = ''
  await Promise.all([manager().save(input, authorize), manager().save(input, authorize)])
  expect(state.rows).toHaveLength(1)
  expect(state.writes).toHaveLength(1)
  expect(state.rows[0]).toMatchObject({ status: 1, type: 1, group: 'default', models: 'gpt-4o' })
  await expect(manager().save({ ...input, apiKey: 'changed' }, authorize)).rejects.toMatchObject({ status: 409 })
  const operations = JSON.stringify(db.prepare('SELECT * FROM new_api_channel_operations').all())
  for (const value of [secret, token]) expect(operations).not.toContain(value)
})

it('retries a definite rejection and never repeats an unconfirmed POST', async () => {
  const { state } = remote([])
  state.fault = 'busy'
  await expect(manager().save(input, authorize)).rejects.toMatchObject({ status: 429 })
  state.fault = 'lost'
  await expect(manager().save(input, authorize)).rejects.toThrow('待核对')
  state.fault = ''
  await expect(manager().save(input, authorize)).rejects.toThrow('待核对')
  expect(state.writes).toHaveLength(2)
  expect(state.rows).toHaveLength(0)
})

it('patches only editable fields, ignores quota changes and refuses stale console revisions', async () => {
  const { state } = remote()
  const update = await edit({ name: 'New', models: ['a', 'b'] })
  state.rows[0].used_quota++
  await manager().save(update, authorize)
  expect(state.writes).toEqual([{ id: 7, name: 'New', models: 'a,b' }])
  expect(state.rows[0]).toMatchObject({ weight: 42, key: secret, remark: 'original' })
  const stale = await edit({ operationId: 'stale' })
  state.rows[0].weight++
  await expect(manager().save(stale, authorize)).rejects.toMatchObject({ status: 409 })
  expect(state.writes).toHaveLength(1)
})

it('requires a fresh key for each address or protocol change and rechecks permission before each write', async () => {
  const { state } = remote()
  const moved = await edit({ baseUrl: upstream + '/new' })
  await expect(manager().save(moved, authorize)).rejects.toThrow('重新输入')
  await expect(manager().save(await edit({ provider: 'anthropic' }), authorize)).rejects.toThrow('重新输入')
  const update = { ...moved, apiKey: 'replacement' }
  const check = vi.fn().mockImplementationOnce(authorize).mockImplementationOnce(() => { throw new UserError('撤权', 403) })
  await expect(manager().save(update, check)).rejects.toMatchObject({ status: 403 })
  expect(state.writes).toEqual([{ status: 2 }])
  expect(state.rows[0]).toMatchObject({ status: 2, base_url: upstream, key: secret })
  state.fault = 'PUT'
  await expect(manager().save(update, check)).rejects.toThrow('待核对')
  expect(state.rows[0].status).toBe(2)
  state.fault = ''
  await manager().save(update, check)
  expect(state.writes).toEqual([{ status: 2 }, expect.objectContaining({ key: 'replacement', base_url: moved.baseUrl }), { status: 1 }])
  expect(check).toHaveBeenCalledTimes(4)
})

it('detects stale concurrent key-only edits and never guesses that a hidden key was written', async () => {
  const { state } = remote()
  const rotate = await edit({ apiKey: 'replacement' })
  const other = { ...rotate, operationId: 'other', apiKey: 'second' }
  const results = await Promise.allSettled([manager().save(rotate, authorize), manager().save(other, authorize)])
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
  expect(state.rows[0].key).toBe('replacement')
  const next = await edit({ operationId: 'torn', apiKey: 'second' })
  state.fault = 'PUT'
  await expect(manager().save(next, authorize)).rejects.toThrow('待核对')
  await expect(manager().save(next, authorize)).rejects.toThrow('待核对')
  expect(state.writes).toHaveLength(2)
})

it('reconciles a confirmed key rotation after an interrupted readback without repeating it', async () => {
  const { state } = remote()
  const rotate = await edit({ apiKey: 'replacement' })
  state.fault = 'readback'
  await expect(manager().save(rotate, authorize)).rejects.toMatchObject({ status: 503 })
  state.fault = ''
  await manager().save(rotate, authorize)
  expect(state.writes).toHaveLength(1)
  expect(state.rows[0].key).toBe('replacement')
})

it('allows editing console model lists with whitespace and manually disabled empty channels', async () => {
  remote([{ ...fixture, models: 'm, n' }, { ...fixture, id: 2, status: 2, models: '' }])
  const channels = await manager().list()
  expect(channels[0]).toMatchObject({ editable: true, models: ['m', 'n'] })
  expect(channels[1]).toMatchObject({ editable: true, models: [], enabled: false })
})

it('keeps transport exceptions and gateway failure bodies private', async () => {
  const { state } = remote()
  for (const fault of ['error', 'offline']) {
    state.fault = fault
    await expect(manager().list()).rejects.toMatchObject({ status: 503, message: expect.not.stringMatching(/channel-pat|private-upstream/) })
  }
})
