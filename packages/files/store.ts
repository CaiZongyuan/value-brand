import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { bodyLimit } from 'hono/body-limit'
import type { Attachment, User } from '../contracts/index.ts'
import { type App, type Run, UserError } from '../contracts/server.ts'

const maxBytes = 8 * 1024 * 1024
const tooLarge = () => new UserError('每个附件最大 8 MiB。', 413)
const unavailable = () => new UserError('附件不存在或无权读取。', 404)
const textFormats: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
}

function filename(name: string) {
  const value = name.normalize('NFC').trim()
  if (!value || value.startsWith('.') || Buffer.byteLength(value) > 240
    || /[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(value)) throw new UserError('请使用简短的文件名，去掉路径和特殊字符。')
  return value
}

export function decodeText(data: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    throw new UserError('请将文本保存为 UTF-8 后重试。')
  }
}

function detectType(name: string, data: Buffer) {
  const extension = name.split('.').pop()!.toLowerCase()
  if (Object.hasOwn(textFormats, extension) && !data.includes(0)) {
    decodeText(data)
    return textFormats[extension]
  }
  const header = data.subarray(0, 12).toString('latin1')
  if (extension === 'pdf' && header.startsWith('%PDF-')) return 'application/pdf'
  if (extension === 'png' && header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (['jpg', 'jpeg'].includes(extension) && header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (extension === 'gif' && /^GIF8[79]a/.test(header)) return 'image/gif'
  if (extension === 'webp' && /^RIFF[\s\S]{4}WEBP/.test(header)) return 'image/webp'
  throw new UserError('请上传内容与扩展名一致的 TXT、MD、CSV、JSON、PDF 或 PNG、JPEG、GIF、WebP 图片。', 415)
}

export function createStore(app: App, db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS files_attachments (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
      size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS files_owner ON files_attachments(owner_id, size);
  `)
  const owned = db.prepare('SELECT id, name, mime, size FROM files_attachments WHERE id = ? AND owner_id = ?')
  const hasGrants = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'attachment_access'")
  const insert = db.prepare(`
    INSERT INTO files_attachments (id, owner_id, name, mime, size, data, created_at, generation)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT coalesce(sum(size), 0) FROM files_attachments WHERE owner_id = ?) + ? <= ?
  `)

  function save(owner: string, name: string, mime: string, data: Buffer, generation: string | null = null) {
    const id = randomUUID()
    const size = data.length
    const result = insert.run(id, owner, name, mime, size, data, Date.now(), generation, owner, size, 256 * 1024 * 1024)
    if (!result.changes) throw new UserError('附件存储空间已满。', 413)
    return { id, name, mime, size }
  }

  function generate(run: Run, rawName: string, content: string, image = false) {
    const name = filename(rawName)
    const data = Buffer.from(content)
    const mime = image ? 'image/svg+xml' : detectType(name, data)
    const owner = run.requester.id
    const key = createHash('sha256').update(JSON.stringify([owner, run.conversationId, run.id, name, mime])).update(data).digest('hex')
    const file = db.prepare('SELECT id FROM files_attachments WHERE generation = ?').get(key)
      ?? save(owner, name, mime, data, key)
    const label = name.replace(/[\\[\]`*_]/g, '\\$&')
    return `[下载 ${label}](/api/files/${file.id})`
  }

  function findOwned(user: User, id: string) {
    if (typeof id !== 'string' || id.length !== 36) return
    return owned.get(id, user.id) as Attachment | undefined
  }

  function verify(user: User, attachments: Attachment[]) {
    if (!Array.isArray(attachments) || attachments.length > 6) throw new UserError('每条消息最多可附 6 个文件。')
    const seen = new Set<string>()
    return attachments.map(item => {
      // A download grant from another sender never authorizes re-sharing by ID.
      const file = findOwned(user, item?.id)
      if (!file || seen.has(file.id)) throw unavailable()
      seen.add(file.id)
      return { ...file }
    })
  }

  function read(id: string, user: User, allowShared = false) {
    const row = db.prepare('SELECT owner_id, name, mime, size FROM files_attachments WHERE id = ?').get(id)
    if (!row) throw unavailable()
    if (row.owner_id !== user.id) {
      // Messaging installs this table and revokes grants within its membership transaction.
      if (!allowShared || !hasGrants.get()) throw unavailable()
      const allowed = db.prepare('SELECT 1 FROM attachment_access WHERE attachment_id = ? AND user_id = ?').get(id, user.id)
      if (!allowed) throw unavailable()
    }
    const data = db.prepare('SELECT data FROM files_attachments WHERE id = ?').get(id)!.data as Uint8Array<ArrayBuffer>
    return { id, name: String(row.name), mime: String(row.mime), size: Number(row.size), data }
  }

  app.post('/api/files', bodyLimit({ maxSize: maxBytes + 16384, onError: () => { throw tooLarge() } }), async c => {
    const user = c.get('user')
    if (!user) throw new UserError('请登录。', 401)
    const form = await c.req.formData().catch(() => { throw new UserError('无法解析上传表单。') })
    const files = form.getAll('file')
    const file = files[0]
    if (files.length !== 1 || !(file instanceof File) || !file.size) throw new UserError('请上传一个非空文件。')
    if (file.size > maxBytes) throw tooLarge()
    const name = filename(file.name)
    const data = Buffer.from(await file.arrayBuffer())
    return c.json(save(user.id, name, detectType(name, data), data))
  })

  app.get('/api/files/:id', c => {
    const user = c.get('user')
    if (!user) throw new UserError('请登录。', 401)
    const file = read(c.req.param('id'), user, true)
    const disposition = /^image\/(png|jpeg|gif|webp)$/.test(file.mime) ? 'inline' : 'attachment'
    const encoded = encodeURIComponent(file.name).replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16))
    return new Response(file.data, { headers: {
      'Content-Type': file.mime.startsWith('text/') ? file.mime + '; charset=utf-8' : file.mime,
      'Content-Disposition': `${disposition}; filename*=UTF-8''${encoded}`,
      'Content-Length': String(file.size), 'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
    } })
  })

  return { verify, generate, read, findOwned }
}
