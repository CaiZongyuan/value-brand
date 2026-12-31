import { mkdtempDisposableSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { testServer } from '../../auth/testing.ts'
import { createFiles } from '../index.ts'
import { digest } from '../storage.ts'

const send = vi.fn()
vi.mock('@aws-sdk/client-s3', async importOriginal => ({
  ...await importOriginal<typeof import('@aws-sdk/client-s3')>(),
  S3Client: class {
    send = send
    destroy() {}
  },
}))

const data = Buffer.from('private attachment')
const storedObject = {
  ContentLength: data.length, Metadata: { sha256: digest(data) },
  Body: { transformToByteArray: async () => data },
}

afterEach(() => {
  vi.unstubAllEnvs()
  send.mockReset()
})

async function open(storage = 's3') {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('FILE_STORAGE', storage)
  vi.stubEnv('S3_ENDPOINT', 'https://storage.invalid')
  vi.stubEnv('S3_REGION', 'auto')
  vi.stubEnv('S3_BUCKET', 'test-files')
  vi.stubEnv('S3_ACCESS_KEY_ID', 'test')
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'test')
  send.mockResolvedValue(storedObject)
  const dir = mkdtempDisposableSync(join(tmpdir(), 'files-session-'))
  onTestFinished(() => dir.remove())
  const server = await testServer(join(dir.path, 'instance.sqlite'))
  onTestFinished(() => server.close())
  const { db, app } = server
  db.exec('PRAGMA journal_mode=WAL')
  const files = createFiles(app, { db, dir: dir.path, chat: { valid: () => true } })
  onTestFinished(() => files.close())
  const { headers, token } = await server.login()
  async function logout() {
    const response = await app.request('/api/logout', { method: 'POST', headers })
    expect(response.status).toBe(200)
  }
  function upload() {
    const body = new FormData()
    body.set('file', new Blob([data]), 'private.txt')
    return app.request('/api/files', { method: 'POST', headers, body })
  }
  function expectClean() {
    expect(db.prepare('SELECT id FROM files_attachments').get()).toBeUndefined()
    expect(readdirSync(join(dir.path, 'files'))).toEqual(['.staging'])
    expect(readdirSync(join(dir.path, 'files', '.staging'))).toEqual([])
  }
  return { ...server, headers, token, logout, upload, expectClean }
}

it('rejects an upload revoked during multipart receipt before writing to S3', async () => {
  const { app, headers, logout, expectClean } = await open()
  const body = new TransformStream<Uint8Array, Uint8Array>()
  const writer = body.writable.getWriter()
  const request = new Request('http://localhost/api/files', {
    method: 'POST', headers: { ...headers, 'content-type': 'multipart/form-data; boundary=file' },
    body: body.readable, duplex: 'half',
  } as RequestInit)
  const pending = app.request(request)
  await writer.write(Buffer.from('--file\r\nContent-Disposition: form-data; name="file"; filename="private.txt"\r\n\r\n'))
  await writer.write(data)
  await logout()
  await writer.write(Buffer.from('\r\n--file--\r\n'))
  await writer.close()
  expect((await pending).status).toBe(401)
  expect(send).not.toHaveBeenCalled()
  expectClean()
})

it.each(['expiry', 'owner change'])('checks for session %s atomically with local publication', async change => {
  const { db, token, login, upload, expectClean } = await open('local')
  const other = await login('user2@example.test')
  using writer = new DatabaseSync(db.location()!)
  const writing = writer.prepare("SELECT 1 FROM files_attachments WHERE state = 'writing'")
  let revoked = false
  // Commit from another connection just before publication takes the write lock.
  db.setAuthorizer((op, table, column) => {
    const begin = op === constants.SQLITE_TRANSACTION && table === 'BEGIN'
    const publish = op === constants.SQLITE_UPDATE && table === 'files_attachments' && column === 'state'
    if (!revoked && (begin || publish) && writing.get()) {
      const result = change === 'expiry'
        ? writer.prepare('UPDATE auth_session SET expiresAt = ? WHERE token = ?').run(new Date(0).toISOString(), token)
        : writer.prepare('UPDATE auth_session SET userId = ? WHERE token = ?').run(other.user.id, token)
      revoked = result.changes === 1
    }
    return constants.SQLITE_OK
  })
  const response = await upload()
  expect(revoked).toBe(true)
  expect(response.status).toBe(401)
  expectClean()
})

it('removes the object and releases quota when logout wins during S3 storage', async () => {
  const { upload, logout, expectClean } = await open()
  send.mockImplementationOnce(async () => {
    await logout()
    return {}
  })
  expect((await upload()).status).toBe(401)
  const put = send.mock.calls[0][0]
  const remove = send.mock.calls.at(-1)![0]
  expect(put).toBeInstanceOf(PutObjectCommand)
  expect(remove).toBeInstanceOf(DeleteObjectCommand)
  expect(remove.input.Key).toBe(put.input.Key)
  expectClean()
})

it('keeps a retryable tombstone if S3 cannot remove an upload revoked during verification', async () => {
  const { app, db, login, logout, upload } = await open()
  const phone = await login()
  send.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
    await logout()
    return storedObject
  }).mockRejectedValueOnce(new Error('storage unavailable'))
  expect((await upload()).status).toBe(401)
  const row = db.prepare('SELECT id, state, due_at FROM files_attachments').get()!
  expect(row.state).toBe('deleting')
  expect(row.due_at).toBeGreaterThan(Date.now())
  expect((await app.request('/api/files/' + row.id, { headers: phone.headers })).status).toBe(404)
})

it('withholds the file size on an invalid range if logout wins during metadata lookup', async () => {
  const { app, db, headers, token, upload } = await open('local')
  const file = await upload()
  expect(file.status).toBe(200)
  using writer = new DatabaseSync(db.location()!)
  let revoked = false
  db.setAuthorizer((op, table, column) => {
    if (!revoked && op === constants.SQLITE_READ && table === 'files_attachments' && column === 'name') {
      revoked = writer.prepare('DELETE FROM auth_session WHERE token = ?').run(token).changes === 1
    }
    return constants.SQLITE_OK
  })
  const path = '/api/files/' + (await file.json()).id
  const response = await app.request(path, { headers: { ...headers, range: 'bytes=999-' } })
  expect(revoked).toBe(true)
  expect(response.status).toBe(401)
  expect(response.headers.has('content-range')).toBe(false)
})

it.each(['GET', 'HEAD', 'range'])('withholds %s after logout during S3 access and keeps the other session live', async kind => {
  const { app, headers, login, upload, logout } = await open()
  const phone = await login()
  const file = await upload()
  expect(file.status).toBe(200)
  const path = '/api/files/' + (await file.json()).id
  send.mockImplementationOnce(async () => {
    await logout()
    if (kind === 'range') return {
      ...storedObject, ContentLength: 7, ContentRange: 'bytes 0-6/' + data.length,
      Body: { transformToByteArray: async () => data.subarray(0, 7) },
    }
    return storedObject
  })
  const response = await app.request(path, kind === 'range'
    ? { headers: { ...headers, range: 'bytes=0-6' } }
    : { method: kind, headers })
  expect(response.status).toBe(401)
  expect(response.headers.has('content-disposition')).toBe(false)
  expect(await response.text()).not.toContain('private')
  expect(await (await app.request(path, { headers: phone.headers })).text()).toBe(data.toString())
})
