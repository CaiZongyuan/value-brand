import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Attachment, User } from '../../contracts/index.ts'
import { type AppEnv, type Run, UserError } from '../../contracts/server.ts'
import { createFiles } from '../index.ts'

export const alice: User = { id: 'alice', name: '小夏', email: 'a@example.com', role: 'user' }
export const bob: User = { id: 'bob', name: '顾问', email: 'b@example.com', role: 'admin' }

export function run(attachments: Attachment[] = []): Run {
  return {
    id: 'run-1', requester: alice, conversationId: 'topic', scope: 'private', audienceVersion: 1, history: [],
    agent: { id: 'agent:alice', kind: 'agent', name: 'Vivian', ownerId: alice.id },
    source: {
      id: 'message', conversationId: 'topic', seq: 1, version: 1, createdAt: 1,
      sender: { id: alice.id, kind: 'human', name: alice.name },
      text: '请安排行程', status: 'sent', mentions: [], attachments,
    },
  }
}

// Also serves as the isolated Hono CLI entry point for the routes in this package.
export function fixture(db = new DatabaseSync(':memory:')) {
  const dir = mkdtempSync(join(tmpdir(), 'vivian-files-'))
  const app = new Hono<AppEnv>()
  app.onError((error, c) => {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status })
    return c.json({ error: 'unexpected' }, 500)
  })
  app.use('/api/*', async (c, next) => {
    const user = [alice, bob].find(u => u.id === c.req.header('x-user'))
    if (!user) throw new UserError('请登录。', 401)
    c.set('user', user)
    await next()
  })
  const services = { db, dir, community: false, chat: { valid: () => true } }
  const files = createFiles(app, services, 'standalone')
  db.exec(`CREATE TABLE IF NOT EXISTS attachment_access(attachment_id TEXT, user_id TEXT, room_id TEXT,
    PRIMARY KEY(attachment_id,user_id,room_id))`)

  function get(path: string, user: User = alice) {
    return app.request(path, { headers: { 'x-user': user.id } })
  }
  function upload(name: string, data: BlobPart, user: User = alice) {
    const body = new FormData()
    body.set('file', new Blob([data]), name)
    return app.request('/api/files', { method: 'POST', body, headers: { 'x-user': user.id } })
  }
  function use(name: string, current = run()) {
    const tool = files.context(current).tools.find(t => t.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return (input: Record<string, unknown>, signal = new AbortController().signal) => tool.execute(input, signal)
  }
  function close() {
    files.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  return { db, dir, app, services, files, get, upload, use, close }
}

function cli() {
  process.env.FILE_STORAGE = 'local'
  const f = fixture()
  process.once('exit', () => f.close())
  return f.app
}

export default import.meta.env?.VITEST ? undefined : cli()
