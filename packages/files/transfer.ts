import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import Busboy from '@fastify/busboy'
import { UserError } from '../contracts/server.ts'
import { filename, maxBytes, tooLarge } from './formats.ts'
import { type ByteRange, digest, failure as storageFailure } from './storage.ts'

class Throttled extends UserError {
  readonly seconds: number
  constructor(seconds: number) {
    super(`附件传输已达上限，请在 ${seconds} 秒后重试。`, 429)
    this.seconds = seconds
  }
}

export function userError(error: unknown) {
  if (error instanceof UserError) return error
  const cause = (error ?? {}) as NodeJS.ErrnoException & { errcode?: number }
  if (cause.code === 'ENOSPC' || cause.code === 'EDQUOT' || cause.errcode === 13) {
    return new UserError('附件存储磁盘空间不足，请联系管理员。', 507)
  }
  if (cause.name === 'AbortError' || cause.name === 'TimeoutError') return new UserError('附件传输超时或已取消，请重试。', 408)
  return new UserError('附件存储暂时不可用，请稍后重试。', 503)
}

// Count the received bytes even for malformed forms and requests without Content-Length.
export function transfers(concurrency: number, requests: number, bytes: number) {
  const accounts = new Map<string, { active: number; requests: number; bytes: number; until: number }>()
  let active = 0
  let sweepAt = 0
  return async (owner: string, work: (charge: (size: number) => void) => Promise<Response>) => {
    const now = Date.now()
    if (now >= sweepAt) {
      for (const [id, usage] of accounts) if (!usage.active && usage.until <= now) accounts.delete(id)
      sweepAt = now + 60000
    }
    const usage = accounts.get(owner) ?? { active: 0, requests: 0, bytes: 0, until: 0 }
    if (usage.until <= now) {
      usage.requests = 0
      usage.bytes = 0
      usage.until = now + 60000
    }
    accounts.set(owner, usage)
    function charge(size: number) {
      if (usage.bytes + size > bytes || usage.requests > requests) {
        throw new Throttled(Math.max(1, Math.ceil((usage.until - Date.now()) / 1000)))
      }
      usage.bytes += size
    }
    usage.active++
    active++
    try {
      if (usage.active > concurrency || active > concurrency * 4) throw new Throttled(2)
      usage.requests++
      charge(0)
      return await work(charge)
    } catch (error) {
      if (error instanceof Throttled) {
        return Response.json({ error: error.message }, { status: 429, headers: {
          'Retry-After': String(error.seconds), 'Cache-Control': 'private, no-store',
        } })
      }
      throw userError(error)
    } finally {
      usage.active--
      active--
    }
  }
}

export function parseRange(value: string, size: number): ByteRange | undefined {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value.trim())
  if (!parts || (!parts[1] && !parts[2])) return
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
  const end = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1
  if (start <= end) return { start, end }
}

export async function receive(request: Request, path: string, charge: (size: number) => void, signal: AbortSignal) {
  const invalid = () => new UserError('请上传一个非空文件。')
  const formLimit = maxBytes + 16384
  if (Number(request.headers.get('content-length')) > formLimit) throw tooLarge()
  const type = request.headers.get('content-type') ?? ''
  if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) throw invalid()
  let form
  try {
    form = new Busboy({ headers: { 'content-type': type }, preservePath: true,
      limits: { fileSize: maxBytes, files: 1, parts: 16, fieldSize: 16384, headerSize: 16384 } })
  } catch {
    throw invalid()
  }
  let name = ''
  let size = 0
  let write: Promise<void> | undefined
  let failure: unknown
  const hash = createHash('sha256')
  const stop = new AbortController()
  const combined = AbortSignal.any([signal, stop.signal])
  const reader = request.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  combined.addEventListener('abort', cancel, { once: true })
  async function* input() {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      size += value.length
      if (size > formLimit) throw tooLarge()
      charge(value.length)
      yield value
    }
  }
  form.on('partsLimit', () => { failure = invalid() })
  form.on('filesLimit', () => { failure = invalid() })
  form.on('field', field => { if (field === 'file') failure = invalid() })
  form.on('file', (field, stream, original) => {
    if (field !== 'file' || !original) {
      stream.resume()
      return
    }
    name = original
    stream.on('data', chunk => hash.update(chunk))
    stream.on('limit', () => { failure = tooLarge() })
    const output = createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true })
    write = pipeline(stream, output, { signal: combined }).catch(error => {
      failure ??= error
      stop.abort()
    })
  })
  try {
    await pipeline(input, form, { signal: combined })
  } catch (error) {
    failure ??= error instanceof UserError || signal.aborted ? error : invalid()
    combined.removeEventListener('abort', cancel)
    stop.abort()
  } finally {
    combined.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  await write
  if (failure) throw failure
  if (!name) throw invalid()
  name = filename(name)
  const data = await readFile(path, { signal })
  if (!data.length) throw invalid()
  const checksum = hash.digest('hex')
  if (digest(data) !== checksum) throw storageFailure()
  return { name, data, checksum }
}
