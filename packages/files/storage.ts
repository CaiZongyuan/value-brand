import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UserError } from '../contracts/server.ts'
import { maxBytes } from './formats.ts'

export type ByteRange = { start: number; end: number }
export type ObjectInfo = { id: string; size: number; digest: string; storage: string }
export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
export const failure = () => new UserError('附件存储暂时不可用或校验失败，请稍后重试。', 503)

export function checkBytes(file: ObjectInfo, data: Uint8Array, range?: ByteRange) {
  if (range) {
    if (data.length !== range.end - range.start + 1) throw failure()
  } else if (file.size !== data.length || (file.digest && file.digest !== digest(data))) throw failure()
}

function configuration() {
  const mode = process.env.FILE_STORAGE || 'local'
  if (mode === 'local') return
  if (mode !== 's3') throw new Error('FILE_STORAGE 必须为 local 或 s3。')
  const { S3_ENDPOINT, S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env
  const endpoint = URL.parse(S3_ENDPOINT ?? '')
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !S3_BUCKET || !S3_REGION
    || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(S3_BUCKET)) {
    throw new Error('请核对 S3_ENDPOINT、S3_BUCKET、S3_REGION、S3_ACCESS_KEY_ID 和 S3_SECRET_ACCESS_KEY。')
  }
  return {
    endpoint: endpoint.origin, bucket: S3_BUCKET, region: S3_REGION,
    credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
  }
}

export function createStorage(dir: string) {
  const config = configuration()
  // Bind remote objects to their bucket. A config change must never delete data in an unrelated bucket.
  const storage = config ? 's3:' + digest(Buffer.from(config.endpoint + '/' + config.bucket)) : 'local'
  const remote = config && import('./s3.ts').then(({ connect }) => connect(config))
  const root = join(dir, 'files')
  const staging = join(root, '.staging')
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  function path(id: string) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(id)) throw failure()
    return join(root, id)
  }
  const stage = (id: string) => join(staging, id + '.part')

  async function get(file: ObjectInfo, signal: AbortSignal, range?: ByteRange) {
    if (file.size > maxBytes || file.size <= 0) throw failure()
    let data: Buffer<ArrayBuffer>
    if (file.storage === 'local') {
      const handle = await open(path(file.id), 'r')
      try {
        if ((await handle.stat()).size !== file.size) throw failure()
        if (range) {
          const bytes = Buffer.alloc(range.end - range.start + 1)
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, range.start)
          data = bytes.subarray(0, bytesRead)
        } else data = await handle.readFile({ signal })
      } finally {
        await handle.close()
      }
    } else {
      if (!remote || file.storage !== storage) throw failure()
      data = await (await remote).get(file, signal, range)
    }
    checkBytes(file, data, range)
    return data
  }

  async function head(file: ObjectInfo, signal: AbortSignal) {
    if (file.storage === 'local') {
      if ((await stat(path(file.id))).size !== file.size) throw failure()
    } else {
      if (!remote || file.storage !== storage) throw failure()
      await (await remote).head(file, signal)
    }
  }

  async function put(file: ObjectInfo, data: Buffer, signal: AbortSignal, staged = false) {
    const destination = path(file.id)
    if (remote) {
      await (await remote).put(file, data, signal)
      await get(file, signal)
    } else {
      const temporary = stage(file.id)
      try {
        if (!staged) {
          await writeFile(temporary, data, { mode: 0o600, flush: true, signal })
          checkBytes(file, await readFile(temporary, { signal }))
        }
        await rename(temporary, destination)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
    }
  }

  async function remove(file: ObjectInfo, signal: AbortSignal) {
    if (file.storage === 'local') await rm(path(file.id), { force: true })
    else {
      if (!remote || file.storage !== storage) throw failure()
      await (await remote).remove(file.id, signal)
    }
  }

  async function cleanStaging(signal: AbortSignal) {
    for (const name of await readdir(staging)) {
      signal.throwIfAborted()
      if (!/^[a-z0-9_-]+\.part$/i.test(name)) continue
      const item = join(staging, name)
      const info = await stat(item).catch(() => undefined)
      if (info && info.mtimeMs < Date.now() - 3600000) await rm(item, { force: true })
    }
  }
  return { storage, stage, put, get, head, remove, cleanStaging, close: () => remote?.then(s3 => s3.close()) }
}
