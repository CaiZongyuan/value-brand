import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import type { User } from '../contracts/index.ts'
import { type App, type Base, type Run, UserError } from '../contracts/server.ts'
import { detectType, filename } from './formats.ts'
import type { Access } from './network.ts'
import { repository } from './repository.ts'
import { parseRange, receive, transfers } from './transfer.ts'

export function createStore(app: App, { db, dir, community = false }: Pick<Base, 'db' | 'dir'> & { community?: boolean }, shutdown: AbortSignal) {
  const files = repository(db, dir, shutdown, community)
  const upload = transfers(3, 32, 64 * 1024 * 1024)
  const download = transfers(6, 240, 256 * 1024 * 1024)
  const generating = new Map<string, Promise<{ id: string }>>()

  async function generate(run: Run, rawName: string, content: string, access: Access, image = false) {
    const name = filename(rawName)
    const data = Buffer.from(content)
    const mime = image ? 'image/svg+xml' : detectType(name, data)
    const owner = run.requester.id
    const key = createHash('sha256').update(JSON.stringify([owner, run.conversationId, run.id, name, mime])).update(data).digest('hex')
    const existing = db.prepare("SELECT id FROM files_attachments WHERE generation = ? AND state = 'ready'").get(key)
    let file = existing
    if (!file) {
      let pending = generating.get(key)
      if (!pending) {
        pending = files.save(owner, name, mime, data, { generation: key, access }).finally(() => generating.delete(key))
        generating.set(key, pending)
      }
      file = await pending
    }
    const label = name.replace(/[\\[\]`*_]/g, '\\$&')
    return `[下载 ${label}](/api/files/${file.id})`
  }

  async function read(id: string, user: User, access: Access) {
    const file = files.authorize(id, user)
    if (file.mime.startsWith('audio/')) throw new UserError('暂不支持语音转写，请提供文字版。', 415)
    const data = await files.read(file, access.signal)
    access.check()
    return { name: file.name, mime: file.mime, data: data! }
  }

  app.post('/api/files', c => {
    const user = c.get('user')
    if (!user) throw new UserError('请登录。', 401)
    const sessionId = c.get('authSession')?.id
    return upload(user.id, async charge => {
      const signal = AbortSignal.any([shutdown, c.req.raw.signal, AbortSignal.timeout(120000)])
      const id = randomUUID()
      const path = files.stage(id)
      try {
        const { name, data, checksum } = await receive(c.req.raw, path, charge, signal)
        return c.json(await files.save(user.id, name, detectType(name, data), data, { id, signal, checksum, sessionId }))
      } finally {
        await rm(path, { force: true }).catch(() => console.warn('Attachment staging cleanup deferred', id))
      }
    })
  })

  // Hono dispatches HEAD through the GET handler with the original request method.
  app.get('/api/files/:id', c => {
    const user = c.get('user')
    if (!user) throw new UserError('请登录。', 401)
    const sessionId = c.get('authSession')?.id
    return download(user.id, async charge => {
      const file = files.authorize(c.req.param('id'), user, true, sessionId)
      const head = c.req.method === 'HEAD'
      const etag = `"${file.digest || file.id}"`
      const requested = c.req.header('Range')
      const condition = c.req.header('If-Range')
      let range
      if (!head && requested !== undefined && (!condition || condition === etag)) {
        range = parseRange(requested, file.size)
        if (!range) return new Response(null, { status: 416, headers: {
          'Content-Range': `bytes */${file.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
        } })
      }
      const size = range ? range.end - range.start + 1 : file.size
      if (!head) charge(size)
      const signal = AbortSignal.any([shutdown, c.req.raw.signal, AbortSignal.timeout(60000)])
      const data = await files.read(file, signal, range, head)
      signal.throwIfAborted()
      files.authorize(file.id, user, true, sessionId)
      const disposition = /^(image\/(png|jpeg|gif|webp)|audio\/\w+)$/.test(file.mime) ? 'inline' : 'attachment'
      const encoded = encodeURIComponent(file.name).replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16))
      return new Response(data, { status: range ? 206 : 200, headers: {
        'Content-Type': file.mime.startsWith('text/') ? file.mime + '; charset=utf-8' : file.mime,
        'Content-Disposition': `${disposition}; filename*=UTF-8''${encoded}`,
        'Content-Length': String(size), 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes', ETag: etag,
        ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${file.size}` }),
        'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
      } })
    })
  })

  return { verify: files.verify, generate, read, findOwned: files.findOwned, start: files.start }
}
