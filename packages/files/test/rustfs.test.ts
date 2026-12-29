import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CreateBucketCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { createFiles } from '../index.ts'
import { bob, fixture } from './app.ts'

// Opt in with a local RustFS binary. Never use a configured endpoint, bucket, or account.
it.skipIf(!process.env.RUSTFS_BIN)('round-trips private attachments through isolated RustFS', async () => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback port')
  const bind = '127.0.0.1:' + address.port
  await new Promise<void>(done => probe.close(() => done()))
  const dir = mkdtempSync(join(tmpdir(), 'vivian-rustfs-'))
  const volume = join(dir, 'data')
  mkdirSync(volume)
  const accessKeyId = randomBytes(10).toString('hex')
  const secretAccessKey = randomBytes(20).toString('hex')
  const endpoint = 'http://' + bind
  const region = 'us-east-1'
  const Bucket = 'test-' + randomUUID()
  const server = spawn(resolve(process.env.RUSTFS_BIN!), ['server', '--address', bind, volume], {
    cwd: dir, windowsHide: true, stdio: 'ignore',
    env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, RUSTFS_CONSOLE_ENABLE: 'false',
      RUSTFS_ACCESS_KEY: accessKeyId, RUSTFS_SECRET_KEY: secretAccessKey },
  })
  const client = new S3Client({ endpoint, region, credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, maxAttempts: 1 })
  let f: ReturnType<typeof fixture> | undefined
  try {
    await once(server, 'spawn')
    await vi.waitFor(async () => {
      if (server.exitCode !== null) throw new Error('RustFS exited with ' + server.exitCode)
      await client.send(new CreateBucketCommand({ Bucket }))
    }, { timeout: 15000, interval: 250 })
    vi.stubEnv('FILE_STORAGE', 's3')
    vi.stubEnv('S3_ENDPOINT', endpoint)
    vi.stubEnv('S3_BUCKET', Bucket)
    vi.stubEnv('S3_REGION', region)
    vi.stubEnv('S3_ACCESS_KEY_ID', accessKeyId)
    vi.stubEnv('S3_SECRET_ACCESS_KEY', secretAccessKey)
    const db = new DatabaseSync(':memory:')
    f = fixture(db)
    const legacy = randomUUID()
    db.prepare(`INSERT INTO files_attachments(id, owner_id, name, mime, size, data, created_at)
      VALUES (?, 'alice', 'old.txt', 'text/plain', 3, ?, 1)`).run(legacy, Buffer.from('old'))
    const row = db.prepare('SELECT storage, length(data) AS backup FROM files_attachments WHERE id = ?')
    await vi.waitFor(() => expect(row.get(legacy)).toMatchObject({ storage: expect.stringMatching(/^s3:/), backup: 3 }))
    const head = (id: string) => client.send(new HeadObjectCommand({ Bucket, Key: 'attachments/' + id }))
    expect((await head(legacy)).ContentLength).toBe(3)
    expect(await (await f.get('/api/files/' + legacy)).text()).toBe('old')
    const response = await f.upload('private.txt', 'private-content')
    expect(response.status).toBe(200)
    const { id } = await response.json()
    const path = '/api/files/' + id
    expect(row.get(id)?.backup).toBe(0)
    expect((await head(id)).ContentLength).toBe(15)
    expect((await f.get(path, bob)).status).toBe(404)
    const anonymous = await fetch(`${endpoint}/${Bucket}/attachments/${id}`)
    expect(anonymous.status).toBe(403)
    await anonymous.body?.cancel()
    db.prepare('INSERT INTO attachment_access VALUES (?, ?, ?)').run(id, bob.id, 'room')
    const check = () => f!.app.request(path, { method: 'HEAD', headers: { 'x-user': bob.id } })
    expect((await check()).status).toBe(200)
    expect(await (await f.get(path, bob)).text()).toBe('private-content')
    const slice = await f.app.request(path, { headers: { 'x-user': bob.id, Range: 'bytes=2-5' } })
    expect(slice.status).toBe(206)
    expect(await slice.text()).toBe('ivat')
    db.exec('DELETE FROM attachment_access')
    expect((await check()).status).toBe(404)
    db.prepare('UPDATE files_attachments SET due_at = 1 WHERE id = ?').run(id)
    f.files.close()
    const restarted = createFiles(new Hono(), f.services)
    try {
      await vi.waitFor(() => expect(row.get(id)).toBeUndefined(), { timeout: 5000 })
      await expect(head(id)).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      expect((await head(legacy)).ContentLength).toBe(3)
    } finally {
      restarted.close()
    }
  } finally {
    f?.close()
    vi.unstubAllEnvs()
    client.destroy()
    if (server.pid && server.exitCode === null && !server.signalCode) {
      const exited = once(server, 'exit')
      server.kill()
      await exited
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}, 30000)
