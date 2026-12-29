import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UserError } from '../../contracts/server.ts'
import { alice, bob, fixture, run } from './app.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => {
  vi.stubEnv('FILE_STORAGE', 'local')
  f = fixture()
  vi.stubEnv('MCP_URL', undefined)
})
afterEach(() => {
  f.close()
  vi.unstubAllEnvs()
})

it('binds upload metadata to the sender and revokes each room grant separately', async () => {
  const response = await f.upload('预约.txt', '三人，下午三点')
  expect(response.status).toBe(200)
  const file = await response.json()
  expect(file).toEqual({ id: expect.any(String), name: '预约.txt', mime: 'text/plain', size: 21 })
  const path = `/api/files/${file.id}`
  expect((await f.app.request(path)).status).toBe(401)
  const privateFile = await f.get(path)
  expect(privateFile.headers.get('content-disposition')).toContain(encodeURIComponent(file.name))
  expect(privateFile.headers.get('cache-control')).toContain('no-store')
  expect(privateFile.headers.get('x-content-type-options')).toBe('nosniff')
  expect(await privateFile.text()).toBe('三人，下午三点')
  expect(f.files.verify(alice, [{ ...file, name: 'other', mime: 'text/html', size: -1 }])).toEqual([file])
  expect((await f.get(path, bob)).status).toBe(404)
  const grant = f.db.prepare('INSERT INTO attachment_access VALUES (?, ?, ?)')
  grant.run(file.id, bob.id, 'first')
  grant.run(file.id, bob.id, 'second')
  expect(await (await f.get(path, bob)).text()).toBe('三人，下午三点')
  expect(() => f.files.verify(bob, [file])).toThrow(UserError)
  f.db.exec("DELETE FROM attachment_access WHERE room_id = 'first'")
  expect((await f.get(path, bob)).status).toBe(200)
  f.db.exec('DELETE FROM attachment_access')
  expect((await f.get(path, bob)).status).toBe(404)
  f.db.exec('DROP TABLE attachment_access')
  expect((await f.get(path, bob)).status).toBe(404)
  expect((await f.get(path)).status).toBe(200)
  expect(() => f.files.verify(alice, [file, file])).toThrow(UserError)
  expect(() => f.files.verify(alice, [file, { ...file, id: '../file' }])).toThrow(UserError)
  expect(f.files.verify(alice, [])).toEqual([])
})

it('rejects invalid or oversized multipart uploads before storing any data', async () => {
  expect((await f.upload('empty.txt', '')).status).toBe(400)
  expect((await f.upload('x.png', '<script>')).status).toBe(415)
  expect((await f.upload('x.svg', '<svg/>')).status).toBe(415)
  expect((await f.upload('xx.txt', new Uint8Array([255]))).status).toBe(400)
  expect((await f.upload('x.txt', new Uint8Array(8 * 1024 * 1024 + 20000))).status).toBe(413)
  const malformed = await f.app.request('/api/files', { method: 'POST', body: 'bad', headers: { 'x-user': alice.id } })
  expect(malformed.status).toBe(400)
  expect(f.db.prepare('SELECT count(*) AS n FROM files_attachments').get()?.n).toBe(0)
})

it('requires a visible message reference in the current private topic and supports paging', async () => {
  const file = await (await f.upload('路线.md', '京'.repeat(12000) + '都')).json()
  const hidden = await (await f.upload('私人.txt', '家庭信息')).json()
  const foreign = await (await f.upload('顾问.txt', '其他用户', bob)).json()
  const current = run([{ ...file, name: 'forged' }])
  current.history.push({ ...run([hidden]).source, conversationId: 'other' })
  const context = f.files.context(current)
  expect(context.instructions).toContain(file.id)
  expect(context.instructions).not.toContain('forged')
  expect(context.instructions).not.toContain(hidden.id)
  const read = f.use('read_attachment', current)
  expect(JSON.parse(await read({ id: file.id })).nextOffset).toBe(12000)
  expect(JSON.parse(await read({ id: file.id, offset: 12000 })).text).toBe('都')
  await expect(read({ id: hidden.id })).rejects.toMatchObject({ status: 403 })
  await expect(read({ id: file.id, userId: bob.id })).rejects.toThrow(UserError)
  expect(f.files.context(run([foreign])).instructions).not.toContain(foreign.name)
  await expect(f.use('read_attachment', run([file, foreign]))({ id: foreign.id })).rejects.toMatchObject({ status: 403 })
  const group = f.files.context({ ...current, scope: 'group' })
  expect(group.tools.map(tool => tool.name)).toEqual(['web_search', 'read_webpage'])
  expect(group.instructions).not.toContain(file.id)
  expect(f.files.context({ ...current, scope: 'ops' }).tools).toHaveLength(0)
  expect(f.files.context({ ...current, agent: { ...current.agent, id: 'agent:events' } }).instructions).not.toContain(file.id)
  f.services.chat.valid = () => false
  await expect(read({ id: file.id })).rejects.toMatchObject({ status: 403 })
  expect(f.files.context(current)).toEqual({ instructions: '', tools: [] })
})

it('generates replay-safe authenticated downloads and escapes image and Markdown content', async () => {
  const create = f.use('create_document')
  const draft = { name: '京都[周六].md', content: '# 京都\n三人，下午三点' }
  const link = await create(draft)
  expect(link).toMatch(/^\[下载 京都\\\[周六\\\]\.md\]\(\/api\/files\/[a-f0-9-]+\)$/)
  expect(await f.use('create_document')(draft)).toBe(link)
  expect(f.db.prepare('SELECT count(*) AS n FROM files_attachments').get()?.n).toBe(1)
  const path = link.slice(link.indexOf('/api/'), -1)
  expect((await f.get(path, bob)).status).toBe(404)
  expect(await (await f.get(path)).text()).toBe(draft.content)
  await expect(create({ ...draft, name: '../escape.md' })).rejects.toThrow(UserError)
  await expect(create({ ...draft, name: 'run.sh' })).rejects.toThrow(UserError)
  const image = await f.use('create_image')({ title: '邀约', lines: ['<script>alert(1)</script>', '三人 & 下午'] })
  const download = await f.get(image.slice(image.indexOf('/api/'), -1))
  expect(download.headers.get('content-type')).toBe('image/svg+xml')
  expect(download.headers.get('content-disposition')).toContain('attachment')
  expect(download.headers.get('content-security-policy')).toContain('sandbox')
  const svg = await download.text()
  expect(svg).toContain('&lt;script&gt;')
  expect(svg).not.toContain('<script>')
  expect(svg).toContain('三人 &amp; 下午')
})

it('blocks writes after cancellation, authorization loss and shutdown', async () => {
  const create = f.use('create_document')
  const input = { name: '行程.txt', content: '周六' }
  await expect(create(input, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  f.services.chat.valid = () => false
  await expect(create(input)).rejects.toMatchObject({ status: 403 })
  f.services.chat.valid = () => true
  f.files.close()
  await expect(create(input)).rejects.toMatchObject({ status: 403 })
  expect(f.db.prepare('SELECT count(*) AS n FROM files_attachments').get()?.n).toBe(0)
})
