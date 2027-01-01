export const SHA256_CHUNK_BYTES = 64 * 1024
export const DEFAULT_BOUNDED_TEXT_BYTES = 64 * 1024
export const DEFAULT_WORKSPACE_MAX_FILE_BYTES = 8 * 1024 * 1024
export const DEFAULT_WORKSPACE_MAX_TOTAL_BYTES = 64 * 1024 * 1024

const MAX_FILENAME_UTF8_BYTES = 255
const MAX_RELATIVE_PATH_CHARS = 512
const MAX_RELATIVE_PATH_DEPTH = 16
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
const FORBIDDEN_FILENAME_CHARS_RE = /[\p{Cc}\p{Cf}\\/:*?"<>|~]/u
const FORBIDDEN_RAW_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/
const TEXT_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const OPAQUE_BLOB_NAME_RE = /^[a-f0-9-]{36}\.blob$/i

const MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  parquet: 'application/vnd.apache.parquet',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  webm: 'audio/webm',
  m4a: 'audio/mp4',
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'csv', 'json', 'html', 'css', 'js', 'svg'])

export type FileWorkspaceErrorCode =
  | 'INVALID_FILENAME'
  | 'INVALID_PATH'
  | 'INVALID_STATE'
  | 'TOO_LARGE'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_UTF8'
  | 'CONTROL_CHARS'
  | 'UNAVAILABLE'
  | 'CORRUPT_FILE'
  | 'ABORTED'

export class FileWorkspaceError extends Error {
  readonly code: FileWorkspaceErrorCode

  constructor(code: FileWorkspaceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FileWorkspaceError'
    this.code = code
  }
}

// ============================================================================
// Pure-TS Incremental SHA-256 (FIPS 180-4) with Resumable save()/load() State
// Zero external dependencies and O(1) memory overhead across arbitrary streams.
// ============================================================================

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export type Sha256SavedState = {
  version: 1
  h: [number, number, number, number, number, number, number, number]
  bufferHex: string
  totalBytes: number
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[a-f0-9]*$/i.test(hex)) {
    throw new FileWorkspaceError('INVALID_STATE', 'Invalid hex string in saved SHA-256 state.')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export class IncrementalSha256 {
  private readonly state = new Uint32Array(SHA256_INIT)
  private readonly block = new Uint8Array(64)
  private readonly w = new Uint32Array(64)
  private blockLen = 0
  private totalBytes = 0
  private finalized = false
  private cachedDigest: Uint8Array | null = null

  get bytesProcessed(): number {
    return this.totalBytes
  }

  private compress(data: Uint8Array, offset: number): void {
    const w = this.w
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4
      w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]
      const w2 = w[i - 2]
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = this.state[0]
    let b = this.state[1]
    let c = this.state[2]
    let d = this.state[3]
    let e = this.state[4]
    let f = this.state[5]
    let g = this.state[6]
    let h = this.state[7]

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) | 0

      h = g
      g = f
      f = e
      e = (d + temp1) | 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) | 0
    }

    this.state[0] = (this.state[0] + a) >>> 0
    this.state[1] = (this.state[1] + b) >>> 0
    this.state[2] = (this.state[2] + c) >>> 0
    this.state[3] = (this.state[3] + d) >>> 0
    this.state[4] = (this.state[4] + e) >>> 0
    this.state[5] = (this.state[5] + f) >>> 0
    this.state[6] = (this.state[6] + g) >>> 0
    this.state[7] = (this.state[7] + h) >>> 0
  }

  update(chunk: Uint8Array): this {
    if (this.finalized) {
      throw new FileWorkspaceError('INVALID_STATE', 'Cannot update finalized SHA-256 hasher.')
    }
    const len = chunk.byteLength
    if (len === 0) return this
    this.totalBytes += len
    let offset = 0

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen
      if (len < need) {
        this.block.set(chunk, this.blockLen)
        this.blockLen += len
        return this
      }
      this.block.set(chunk.subarray(0, need), this.blockLen)
      this.compress(this.block, 0)
      this.blockLen = 0
      offset = need
    }

    while (offset + 64 <= len) {
      this.compress(chunk, offset)
      offset += 64
    }

    if (offset < len) {
      const rem = len - offset
      this.block.set(chunk.subarray(offset), 0)
      this.blockLen = rem
    }
    return this
  }

  /**
   * Serializes the exact intermediate SHA-256 state for resumable chunked hashing across reloads.
   */
  save(): Sha256SavedState {
    if (this.finalized) {
      throw new FileWorkspaceError('INVALID_STATE', 'Cannot save a finalized SHA-256 hasher.')
    }
    return {
      version: 1,
      h: [
        this.state[0],
        this.state[1],
        this.state[2],
        this.state[3],
        this.state[4],
        this.state[5],
        this.state[6],
        this.state[7],
      ],
      bufferHex: bytesToHex(this.block.subarray(0, this.blockLen)),
      totalBytes: this.totalBytes,
    }
  }

  /**
   * Restores an IncrementalSha256 instance from a previously saved checkpoint.
   */
  static load(saved: Sha256SavedState): IncrementalSha256 {
    if (!saved || typeof saved !== 'object' || saved.version !== 1) {
      throw new FileWorkspaceError('INVALID_STATE', 'Unsupported SHA-256 saved state version.')
    }
    if (!Array.isArray(saved.h) || saved.h.length !== 8) {
      throw new FileWorkspaceError('INVALID_STATE', 'Saved SHA-256 state must contain 8 hash words.')
    }
    for (const word of saved.h) {
      if (typeof word !== 'number' || !Number.isInteger(word) || word < 0 || word > 0xffffffff) {
        throw new FileWorkspaceError('INVALID_STATE', 'Invalid word in saved SHA-256 state.')
      }
    }
    if (typeof saved.totalBytes !== 'number' || !Number.isSafeInteger(saved.totalBytes) || saved.totalBytes < 0) {
      throw new FileWorkspaceError('INVALID_STATE', 'Invalid totalBytes in saved SHA-256 state.')
    }
    const partial = hexToBytes(saved.bufferHex)
    if (partial.byteLength >= 64 || saved.totalBytes % 64 !== partial.byteLength) {
      throw new FileWorkspaceError('INVALID_STATE', 'Saved SHA-256 buffer length does not match totalBytes.')
    }
    const instance = new IncrementalSha256()
    for (let i = 0; i < 8; i++) instance.state[i] = saved.h[i] >>> 0
    instance.block.set(partial, 0)
    instance.blockLen = partial.byteLength
    instance.totalBytes = saved.totalBytes
    return instance
  }

  digest(): Uint8Array {
    if (this.cachedDigest) return new Uint8Array(this.cachedDigest)
    this.finalized = true

    const padBlock = this.block
    let len = this.blockLen
    padBlock[len++] = 0x80
    if (len > 56) {
      padBlock.fill(0, len, 64)
      this.compress(padBlock, 0)
      len = 0
    }
    padBlock.fill(0, len, 56)

    const totalBits = BigInt(this.totalBytes) * 8n
    const view = new DataView(padBlock.buffer, padBlock.byteOffset, 64)
    view.setUint32(56, Number((totalBits >> 32n) & 0xffffffffn), false)
    view.setUint32(60, Number(totalBits & 0xffffffffn), false)
    this.compress(padBlock, 0)

    const out = new Uint8Array(32)
    const outView = new DataView(out.buffer)
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, this.state[i], false)
    this.cachedDigest = out
    return new Uint8Array(out)
  }

  digestHex(): string {
    return bytesToHex(this.digest())
  }
}

export type StreamByteSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Blob
  | Uint8Array

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return Boolean(value && typeof value === 'object' && typeof (value as ReadableStream<Uint8Array>).getReader === 'function')
}

function isBlobLike(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return Boolean(value && typeof value === 'object' && Symbol.asyncIterator in value)
}

async function* iterateByteChunks(
  source: StreamByteSource,
  chunkBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (signal?.aborted) {
    throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
  }

  if (source instanceof Uint8Array) {
    for (let offset = 0; offset < source.byteLength; offset += chunkBytes) {
      if (signal?.aborted) {
        throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
      }
      yield source.subarray(offset, Math.min(offset + chunkBytes, source.byteLength))
    }
    return
  }

  if (isBlobLike(source)) {
    if (typeof source.stream === 'function') {
      yield* iterateByteChunks(source.stream() as ReadableStream<Uint8Array>, chunkBytes, signal)
      return
    }
    for (let offset = 0; offset < source.size; offset += chunkBytes) {
      if (signal?.aborted) {
        throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
      }
      const buf = await source.slice(offset, Math.min(offset + chunkBytes, source.size)).arrayBuffer()
      yield new Uint8Array(buf)
    }
    return
  }

  if (isReadableStream(source)) {
    const reader = source.getReader()
    let completed = false
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel(signal.reason).catch(() => {})
          completed = true
          throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
        }
        const { done, value } = await reader.read()
        if (done) {
          completed = true
          break
        }
        if (!value || value.byteLength === 0) continue
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
        for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
          if (signal?.aborted) {
            await reader.cancel(signal.reason).catch(() => {})
            completed = true
            throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
          }
          yield bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.byteLength))
        }
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => {})
      }
      reader.releaseLock()
    }
    return
  }

  if (isAsyncIterable(source)) {
    for await (const raw of source) {
      if (signal?.aborted) {
        throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
      }
      if (!raw || raw.byteLength === 0) continue
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
      for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
        if (signal?.aborted) {
          throw new FileWorkspaceError('ABORTED', 'Stream operation aborted.', { cause: signal.reason })
        }
        yield bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.byteLength))
      }
    }
    return
  }

  throw new FileWorkspaceError('INVALID_STATE', 'Unsupported stream source.')
}

export type StreamSha256Options = {
  chunkBytes?: number
  resumeState?: Sha256SavedState
  maxBytes?: number
  signal?: AbortSignal
  onProgress?: (info: { bytesHashed: number; saveState: () => Sha256SavedState }) => void
}

export type StreamSha256Result = {
  digest: string
  bytesHashed: number
}

/**
 * Computes SHA-256 incrementally over 64 KiB chunks without buffering the full payload in memory.
 * Supports checkpointing & resuming via `IncrementalSha256.save()` / `load()` and `resumeState`.
 */
export async function streamSha256(
  stream: StreamByteSource,
  options: StreamSha256Options = {},
): Promise<StreamSha256Result> {
  const chunkBytes = Math.max(
    1,
    Math.min(Math.floor(options.chunkBytes ?? SHA256_CHUNK_BYTES), 1024 * 1024),
  )
  const hasher = options.resumeState ? IncrementalSha256.load(options.resumeState) : new IncrementalSha256()
  const maxBytes = options.maxBytes

  if (maxBytes !== undefined && hasher.bytesProcessed > maxBytes) {
    throw new FileWorkspaceError('TOO_LARGE', `Stream exceeds ${maxBytes} byte limit.`)
  }

  for await (const chunk of iterateByteChunks(stream, chunkBytes, options.signal)) {
    if (maxBytes !== undefined && hasher.bytesProcessed + chunk.byteLength > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `Stream exceeds ${maxBytes} byte limit.`)
    }
    hasher.update(chunk)
    if (options.onProgress) {
      options.onProgress({
        bytesHashed: hasher.bytesProcessed,
        saveState: () => hasher.save(),
      })
    }
  }

  return {
    digest: hasher.digestHex(),
    bytesHashed: hasher.bytesProcessed,
  }
}

// ============================================================================
// Filename & Relative Path Sanitization + Bounded Text Reader
// ============================================================================

const utf8Encoder = new TextEncoder()

/**
 * Validates and normalizes a single filename, blocking Windows reserved device names,
 * UNC paths, NUL/control/BiDi characters, `..`/`.` traversal, trailing dots/spaces,
 * NTFS ADS colons, `.asar`, and NFKC compatibility tricks (e.g. `\uFF0E\uFF0E`, `COM\u00B9`).
 */
export function sanitizeFilename(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new FileWorkspaceError('INVALID_FILENAME', 'Filename must be a string.')
  }
  if (!rawName || FORBIDDEN_RAW_CONTROL_RE.test(rawName)) {
    throw new FileWorkspaceError('INVALID_FILENAME', 'Filename contains forbidden control or NUL characters.')
  }
  if (rawName.startsWith('\\\\') || rawName.includes('\\') || rawName.includes('/')) {
    throw new FileWorkspaceError('INVALID_FILENAME', 'Filename must not contain path separators or UNC prefixes.')
  }
  const normalized = rawName.normalize('NFKC')
  if (
    !normalized ||
    normalized !== normalized.trim() ||
    rawName !== rawName.trim() ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('.') ||
    normalized.endsWith('.') ||
    FORBIDDEN_RAW_CONTROL_RE.test(normalized) ||
    FORBIDDEN_FILENAME_CHARS_RE.test(rawName) ||
    FORBIDDEN_FILENAME_CHARS_RE.test(normalized) ||
    WINDOWS_RESERVED_NAME_RE.test(normalized) ||
    normalized.toLowerCase().endsWith('.asar')
  ) {
    throw new FileWorkspaceError('INVALID_FILENAME', `Unsafe filename "${rawName}".`)
  }
  if (utf8Encoder.encode(normalized).byteLength > MAX_FILENAME_UTF8_BYTES) {
    throw new FileWorkspaceError('INVALID_FILENAME', `Filename exceeds ${MAX_FILENAME_UTF8_BYTES} UTF-8 bytes.`)
  }
  return normalized
}

/**
 * Validates and normalizes a POSIX relative workspace path (`a/b/file.ext`).
 */
export function sanitizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > MAX_RELATIVE_PATH_CHARS) {
    throw new FileWorkspaceError('INVALID_PATH', 'Relative path must be a non-empty string within 512 characters.')
  }
  if (
    FORBIDDEN_RAW_CONTROL_RE.test(rawPath) ||
    rawPath.startsWith('/') ||
    rawPath.endsWith('/') ||
    rawPath.startsWith('\\\\') ||
    rawPath.includes('\\')
  ) {
    throw new FileWorkspaceError('INVALID_PATH', `Unsafe relative path "${rawPath}".`)
  }
  const normalizedFull = rawPath.normalize('NFKC')
  if (
    normalizedFull.startsWith('/') ||
    normalizedFull.endsWith('/') ||
    normalizedFull.startsWith('\\\\') ||
    normalizedFull.includes('\\')
  ) {
    throw new FileWorkspaceError('INVALID_PATH', `Unsafe relative path "${rawPath}".`)
  }
  const rawParts = rawPath.split('/')
  const normParts = normalizedFull.split('/')
  if (rawParts.length !== normParts.length || rawParts.length === 0 || rawParts.length > MAX_RELATIVE_PATH_DEPTH) {
    throw new FileWorkspaceError('INVALID_PATH', `Unsafe relative path depth "${rawPath}".`)
  }
  const safeParts: string[] = []
  for (const part of rawParts) {
    try {
      safeParts.push(sanitizeFilename(part))
    } catch (error) {
      throw new FileWorkspaceError('INVALID_PATH', `Unsafe path segment "${part}" in "${rawPath}".`, { cause: error })
    }
  }
  const joined = safeParts.join('/')
  if (joined.length > MAX_RELATIVE_PATH_CHARS) {
    throw new FileWorkspaceError('INVALID_PATH', 'Normalized relative path exceeds 512 characters.')
  }
  return joined
}

export type BoundedReadTextOptions = {
  maxBytes?: number
  fatalUtf8?: boolean
  rejectControlChars?: boolean
  chunkBytes?: number
  signal?: AbortSignal
}

/**
 * Streams UTF-8 text from a handle, Blob, ReadableStream, AsyncIterable, or Uint8Array with
 * strict mid-stream byte limits, fatal UTF-8 validation, and optional control-character rejection.
 */
export async function boundedReadText(
  source: LocalFileHandle | StreamByteSource,
  options: BoundedReadTextOptions = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_BOUNDED_TEXT_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new FileWorkspaceError('INVALID_STATE', 'maxBytes must be a non-negative integer.')
  }
  const chunkBytes = Math.max(
    1,
    Math.min(Math.floor(options.chunkBytes ?? SHA256_CHUNK_BYTES), 256 * 1024),
  )

  let byteSource: StreamByteSource
  if (isLocalFileHandle(source)) {
    if (source.sizeBytes > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${maxBytes} byte text read limit.`)
    }
    byteSource = await source.openStream({ chunkBytes, signal: options.signal })
  } else {
    if (isBlobLike(source) && source.size > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `Blob exceeds ${maxBytes} byte text read limit.`)
    }
    if (source instanceof Uint8Array && source.byteLength > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `Buffer exceeds ${maxBytes} byte text read limit.`)
    }
    byteSource = source
  }

  const decoder = new TextDecoder('utf-8', { fatal: options.fatalUtf8 !== false })
  let totalRead = 0
  let result = ''

  for await (const chunk of iterateByteChunks(byteSource, chunkBytes, options.signal)) {
    totalRead += chunk.byteLength
    if (totalRead > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `Text stream exceeds ${maxBytes} byte limit.`)
    }
    let piece: string
    try {
      piece = decoder.decode(chunk, { stream: true })
    } catch (error) {
      throw new FileWorkspaceError('INVALID_UTF8', 'Input is not valid UTF-8 text.', { cause: error })
    }
    if (options.rejectControlChars && TEXT_CONTROL_CHARS_RE.test(piece)) {
      throw new FileWorkspaceError('CONTROL_CHARS', 'Text contains forbidden control characters.')
    }
    result += piece
  }

  let trailing: string
  try {
    trailing = decoder.decode()
  } catch (error) {
    throw new FileWorkspaceError('INVALID_UTF8', 'Input ended with truncated UTF-8 sequence.', { cause: error })
  }
  if (trailing) {
    if (options.rejectControlChars && TEXT_CONTROL_CHARS_RE.test(trailing)) {
      throw new FileWorkspaceError('CONTROL_CHARS', 'Text contains forbidden control characters.')
    }
    result += trailing
  }

  return result
}

// ============================================================================
// Capability Detection
// ============================================================================

export type FileClientCapabilities = {
  platform: 'web' | 'desktop' | 'android' | 'ios' | 'node'
  opfs: boolean
  fileSystemAccessPicker: boolean
  directoryPicker: boolean
  readableStream: boolean
  webCryptoSha256: boolean
  nativeAppFiles: boolean
  desktopDeviceFiles: boolean
  maxRecommendedMemoryFileBytes: number
}

export function detectCapabilities(env: Record<string, unknown> = globalThis as Record<string, unknown>): FileClientCapabilities {
  const win = (env.window ?? env) as Record<string, unknown> | undefined
  const nav = (env.navigator ?? win?.navigator) as Record<string, unknown> | undefined
  const storage = nav?.storage as Record<string, unknown> | undefined
  const cryptoObj = (env.crypto ?? win?.crypto) as Record<string, unknown> | undefined
  const subtle = cryptoObj?.subtle as Record<string, unknown> | undefined
  const capacitor = win?.Capacitor as Record<string, unknown> | undefined
  const capPlugins = capacitor?.Plugins as Record<string, unknown> | undefined
  const fiolyAppData = win?.fiolyAppData as Record<string, unknown> | undefined
  const vivianDevice = win?.vivianDevice as Record<string, unknown> | undefined
  const valueBrand = win?.valueBrand as Record<string, unknown> | undefined

  const capPlatform =
    typeof capacitor?.getPlatform === 'function'
      ? String((capacitor.getPlatform as () => unknown)())
      : undefined

  let platform: FileClientCapabilities['platform']
  if (capPlatform === 'android') {
    platform = 'android'
  } else if (capPlatform === 'ios') {
    platform = 'ios'
  } else if (valueBrand || fiolyAppData || vivianDevice) {
    platform = 'desktop'
  } else if (typeof env.window !== 'undefined' && typeof nav !== 'undefined') {
    platform = 'web'
  } else {
    platform = 'node'
  }

  const opfs = typeof storage?.getDirectory === 'function'
  const fileSystemAccessPicker = typeof win?.showOpenFilePicker === 'function'
  const directoryPicker = typeof win?.showDirectoryPicker === 'function'
  const readableStream = typeof ReadableStream === 'function'
  const webCryptoSha256 = typeof subtle?.digest === 'function'
  const nativeAppFiles =
    typeof fiolyAppData?.filesWrite === 'function' ||
    Boolean(capPlugins?.FiolyAppData)
  const desktopDeviceFiles = typeof vivianDevice?.listFolder === 'function'

  return {
    platform,
    opfs,
    fileSystemAccessPicker,
    directoryPicker,
    readableStream,
    webCryptoSha256,
    nativeAppFiles,
    desktopDeviceFiles,
    maxRecommendedMemoryFileBytes: platform === 'android' || platform === 'ios' ? 4 * 1024 * 1024 : 8 * 1024 * 1024,
  }
}

// ============================================================================
// LocalFileHandle & Local-First FileWorkspace (OPFS + In-Memory Fallback)
// ============================================================================

export type LocalFileKind = 'text' | 'binary'

export type LocalFileMeta = {
  path: string
  name: string
  mime: string
  sizeBytes: number
  sha256: string
  kind: LocalFileKind
  updatedAt: number
}

export interface LocalFileHandle {
  readonly path: string
  readonly name: string
  readonly mime: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly kind: LocalFileKind
  readonly updatedAt: number
  stat(): Promise<LocalFileMeta>
  openStream(options?: { chunkBytes?: number; signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>
  readBytes(options?: { maxBytes?: number; signal?: AbortSignal }): Promise<Uint8Array>
  readText(options?: { maxBytes?: number; rejectControlChars?: boolean; signal?: AbortSignal }): Promise<string>
  computeSha256(options?: { signal?: AbortSignal; resumeState?: Sha256SavedState }): Promise<StreamSha256Result>
}

export type WorkspaceWriteSource =
  | string
  | Uint8Array
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>

export interface FileWorkspace {
  readonly backend: 'opfs' | 'memory'
  readonly namespace: string
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
  list(prefix?: string): Promise<LocalFileMeta[]>
  stat(path: string): Promise<LocalFileMeta | null>
  open(path: string): Promise<LocalFileHandle | null>
  importFile(
    path: string,
    source: WorkspaceWriteSource,
    options?: { mime?: string; maxBytes?: number; signal?: AbortSignal },
  ): Promise<LocalFileHandle>
  writeText(path: string, content: string, options?: { mime?: string; maxBytes?: number }): Promise<LocalFileHandle>
  readText(
    path: string,
    options?: { maxBytes?: number; rejectControlChars?: boolean; signal?: AbortSignal },
  ): Promise<string | null>
  exportBytes(
    path: string,
    options?: { maxBytes?: number; signal?: AbortSignal },
  ): Promise<{ bytes: Uint8Array; meta: LocalFileMeta } | null>
  remove(path: string): Promise<boolean>
  clear(): Promise<void>
  usage(): Promise<{ fileCount: number; totalBytes: number; maxTotalBytes: number }>
}

export type OpfsWritableStreamLike = {
  write(data: Uint8Array | string): Promise<void>
  close(): Promise<void>
  abort?(reason?: unknown): Promise<void>
}

export type OpfsFileHandleLike = {
  getFile(): Promise<Blob>
  createWritable(): Promise<OpfsWritableStreamLike>
}

export type OpfsDirectoryHandleLike = {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandleLike>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
}

export type CreateWorkspaceOptions = {
  namespace?: string
  preferredBackend?: 'auto' | 'opfs' | 'memory'
  maxFileBytes?: number
  maxTotalBytes?: number
  opfsRoot?: OpfsDirectoryHandleLike
}

function isLocalFileHandle(value: unknown): value is LocalFileHandle {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as LocalFileHandle).openStream === 'function' &&
      typeof (value as LocalFileHandle).stat === 'function',
  )
}

function inferMime(filePath: string, fallback: string): string {
  const dot = filePath.lastIndexOf('.')
  if (dot <= 0 || dot === filePath.length - 1) return fallback
  const ext = filePath.slice(dot + 1).toLowerCase()
  return MIME_BY_EXTENSION[ext] ?? fallback
}

function inferKind(filePath: string, mime: string): LocalFileKind {
  if (mime.startsWith('text/') || mime.startsWith('application/json') || mime === 'image/svg+xml') {
    return 'text'
  }
  const dot = filePath.lastIndexOf('.')
  if (dot > 0 && TEXT_EXTENSIONS.has(filePath.slice(dot + 1).toLowerCase())) {
    return 'text'
  }
  return 'binary'
}

function validateMime(mime: string | undefined, filePath: string, fallback: string): string {
  if (!mime) return inferMime(filePath, fallback)
  const trimmed = mime.trim()
  if (!trimmed || trimmed.length > 255 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new FileWorkspaceError('INVALID_STATE', `Invalid MIME type "${mime}".`)
  }
  return trimmed
}

function newOpaqueBlobName(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${globalThis.crypto.randomUUID().toLowerCase()}.blob`
  }
  const hex = (len: number) =>
    Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}.blob`
}

function basenameOf(safePath: string): string {
  const idx = safePath.lastIndexOf('/')
  return idx === -1 ? safePath : safePath.slice(idx + 1)
}

function makeReadableStreamFromBytes(bytes: Uint8Array, chunkBytes: number): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      const end = Math.min(offset + chunkBytes, bytes.byteLength)
      // Emit a detached copy of the slice so downstream transfers cannot mutate workspace memory.
      controller.enqueue(bytes.slice(offset, end))
      offset = end
    },
  })
}

async function readBoundedBytesFromStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of iterateByteChunks(stream, SHA256_CHUNK_BYTES, signal)) {
    total += chunk.byteLength
    if (total > maxBytes) {
      throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${maxBytes} byte limit.`)
    }
    chunks.push(chunk.slice())
  }
  const out = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }
  return out
}

function createHandle(
  meta: LocalFileMeta,
  openStreamFn: (options?: { chunkBytes?: number; signal?: AbortSignal }) => Promise<ReadableStream<Uint8Array>>,
  statFn: () => Promise<LocalFileMeta | null>,
  defaultMaxBytes: number,
): LocalFileHandle {
  const handle: LocalFileHandle = {
    path: meta.path,
    name: meta.name,
    mime: meta.mime,
    sizeBytes: meta.sizeBytes,
    sha256: meta.sha256,
    kind: meta.kind,
    updatedAt: meta.updatedAt,
    async stat(): Promise<LocalFileMeta> {
      const latest = await statFn()
      if (!latest) throw new FileWorkspaceError('UNAVAILABLE', `File "${meta.path}" no longer exists.`)
      return latest
    },
    openStream: openStreamFn,
    async readBytes(options = {}): Promise<Uint8Array> {
      const cap = options.maxBytes ?? defaultMaxBytes
      if (meta.sizeBytes > cap) {
        throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${cap} byte limit.`)
      }
      const stream = await openStreamFn({ signal: options.signal })
      return readBoundedBytesFromStream(stream, cap, options.signal)
    },
    async readText(options = {}): Promise<string> {
      return boundedReadText(handle, options)
    },
    async computeSha256(options = {}): Promise<StreamSha256Result> {
      const stream = await openStreamFn({ signal: options.signal })
      return streamSha256(stream, { signal: options.signal, resumeState: options.resumeState })
    },
  }
  return Object.freeze(handle)
}

type StoredEntry = {
  meta: LocalFileMeta
  opaqueName: string
}

class MemoryFileWorkspace implements FileWorkspace {
  readonly backend = 'memory' as const
  private readonly entries = new Map<string, StoredEntry>()
  private readonly blobs = new Map<string, Uint8Array>()

  constructor(
    readonly namespace: string,
    readonly maxFileBytes: number,
    readonly maxTotalBytes: number,
  ) {}

  private totalBytes(): number {
    let sum = 0
    for (const entry of this.entries.values()) sum += entry.meta.sizeBytes
    return sum
  }

  async list(prefix?: string): Promise<LocalFileMeta[]> {
    const out: LocalFileMeta[] = []
    for (const entry of this.entries.values()) {
      if (!prefix || entry.meta.path.startsWith(prefix)) {
        out.push({ ...entry.meta })
      }
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  async stat(rawPath: string): Promise<LocalFileMeta | null> {
    const safePath = sanitizeRelativePath(rawPath)
    const found = this.entries.get(safePath)
    return found ? { ...found.meta } : null
  }

  async open(rawPath: string): Promise<LocalFileHandle | null> {
    const safePath = sanitizeRelativePath(rawPath)
    const found = this.entries.get(safePath)
    if (!found) return null
    return this.buildHandle(found)
  }

  private buildHandle(entry: StoredEntry): LocalFileHandle {
    return createHandle(
      { ...entry.meta },
      async (options = {}) => {
        const current = this.entries.get(entry.meta.path)
        if (!current) throw new FileWorkspaceError('UNAVAILABLE', `File "${entry.meta.path}" was removed.`)
        const blob = this.blobs.get(current.opaqueName)
        if (!blob) throw new FileWorkspaceError('CORRUPT_FILE', `Missing blob for "${entry.meta.path}".`)
        const chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? SHA256_CHUNK_BYTES, 256 * 1024))
        return makeReadableStreamFromBytes(blob, chunkBytes)
      },
      () => this.stat(entry.meta.path),
      this.maxFileBytes,
    )
  }

  async importFile(
    rawPath: string,
    source: WorkspaceWriteSource,
    options: { mime?: string; maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<LocalFileHandle> {
    const safePath = sanitizeRelativePath(rawPath)
    const fileCap = Math.min(options.maxBytes ?? this.maxFileBytes, this.maxFileBytes)
    const existing = this.entries.get(safePath)
    const baseUsage = this.totalBytes() - (existing?.meta.sizeBytes ?? 0)
    const effectiveCap = Math.min(fileCap, this.maxTotalBytes - baseUsage)
    if (effectiveCap < 0) {
      throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
    }

    const fallbackMime = typeof source === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream'
    const mime = validateMime(options.mime, safePath, fallbackMime)
    const byteSource: StreamByteSource = typeof source === 'string' ? utf8Encoder.encode(source) : source
    const knownSize =
      byteSource instanceof Uint8Array ? byteSource.byteLength : isBlobLike(byteSource) ? byteSource.size : null
    if (knownSize !== null) {
      if (knownSize > fileCap) {
        throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${fileCap} byte limit.`)
      }
      if (baseUsage + knownSize > this.maxTotalBytes) {
        throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
      }
    }

    const hasher = new IncrementalSha256()
    const chunks: Uint8Array[] = []
    let sizeBytes = 0

    for await (const chunk of iterateByteChunks(byteSource, SHA256_CHUNK_BYTES, options.signal)) {
      sizeBytes += chunk.byteLength
      if (sizeBytes > fileCap) {
        throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${fileCap} byte limit.`)
      }
      if (baseUsage + sizeBytes > this.maxTotalBytes) {
        throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
      }
      hasher.update(chunk)
      chunks.push(chunk.slice())
    }

    const combined = new Uint8Array(sizeBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }

    const opaqueName = newOpaqueBlobName()
    this.blobs.set(opaqueName, combined)
    if (existing) this.blobs.delete(existing.opaqueName)

    const entry: StoredEntry = {
      opaqueName,
      meta: {
        path: safePath,
        name: basenameOf(safePath),
        mime,
        sizeBytes,
        sha256: hasher.digestHex(),
        kind: inferKind(safePath, mime),
        updatedAt: Date.now(),
      },
    }
    this.entries.set(safePath, entry)
    return this.buildHandle(entry)
  }

  async writeText(
    path: string,
    content: string,
    options: { mime?: string; maxBytes?: number } = {},
  ): Promise<LocalFileHandle> {
    if (typeof content !== 'string') {
      throw new FileWorkspaceError('INVALID_STATE', 'writeText content must be a string.')
    }
    return this.importFile(path, content, {
      mime: options.mime ?? inferMime(sanitizeRelativePath(path), 'text/plain; charset=utf-8'),
      maxBytes: options.maxBytes,
    })
  }

  async readText(
    rawPath: string,
    options: { maxBytes?: number; rejectControlChars?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | null> {
    const handle = await this.open(rawPath)
    if (!handle) return null
    return handle.readText(options)
  }

  async exportBytes(
    rawPath: string,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<{ bytes: Uint8Array; meta: LocalFileMeta } | null> {
    const handle = await this.open(rawPath)
    if (!handle) return null
    const bytes = await handle.readBytes(options)
    return { bytes, meta: await handle.stat() }
  }

  async remove(rawPath: string): Promise<boolean> {
    const safePath = sanitizeRelativePath(rawPath)
    const existing = this.entries.get(safePath)
    if (!existing) return false
    this.entries.delete(safePath)
    this.blobs.delete(existing.opaqueName)
    return true
  }

  async clear(): Promise<void> {
    this.entries.clear()
    this.blobs.clear()
  }

  async usage(): Promise<{ fileCount: number; totalBytes: number; maxTotalBytes: number }> {
    return {
      fileCount: this.entries.size,
      totalBytes: this.totalBytes(),
      maxTotalBytes: this.maxTotalBytes,
    }
  }
}

class OpfsFileWorkspace implements FileWorkspace {
  readonly backend = 'opfs' as const
  private indexLoaded = false
  private readonly entries = new Map<string, StoredEntry>()

  constructor(
    readonly namespace: string,
    readonly maxFileBytes: number,
    readonly maxTotalBytes: number,
    private readonly nsDir: OpfsDirectoryHandleLike,
    private readonly blobsDir: OpfsDirectoryHandleLike,
  ) {}

  private async ensureIndexLoaded(): Promise<void> {
    if (this.indexLoaded) return
    try {
      const idxHandle = await this.nsDir.getFileHandle('index.json')
      const file = await idxHandle.getFile()
      const rawText = await boundedReadText(file, { maxBytes: 4 * 1024 * 1024 })
      const parsed = JSON.parse(rawText) as { entries?: StoredEntry[] }
      if (Array.isArray(parsed?.entries)) {
        for (const item of parsed.entries) {
          if (item?.meta?.path && typeof item.opaqueName === 'string' && OPAQUE_BLOB_NAME_RE.test(item.opaqueName)) {
            this.entries.set(item.meta.path, item)
          }
        }
      }
    } catch {
      // Missing or brand-new index starts empty.
    }
    this.indexLoaded = true
  }

  private async saveIndex(): Promise<void> {
    const idxHandle = await this.nsDir.getFileHandle('index.json', { create: true })
    const writable = await idxHandle.createWritable()
    try {
      const payload = JSON.stringify({ version: 1, entries: Array.from(this.entries.values()) })
      await writable.write(utf8Encoder.encode(payload))
      await writable.close()
    } catch (error) {
      await writable.abort?.(error).catch(() => {})
      throw error
    }
  }

  private totalBytes(): number {
    let sum = 0
    for (const entry of this.entries.values()) sum += entry.meta.sizeBytes
    return sum
  }

  async list(prefix?: string): Promise<LocalFileMeta[]> {
    await this.ensureIndexLoaded()
    const out: LocalFileMeta[] = []
    for (const entry of this.entries.values()) {
      if (!prefix || entry.meta.path.startsWith(prefix)) {
        out.push({ ...entry.meta })
      }
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  async stat(rawPath: string): Promise<LocalFileMeta | null> {
    await this.ensureIndexLoaded()
    const safePath = sanitizeRelativePath(rawPath)
    const found = this.entries.get(safePath)
    return found ? { ...found.meta } : null
  }

  async open(rawPath: string): Promise<LocalFileHandle | null> {
    await this.ensureIndexLoaded()
    const safePath = sanitizeRelativePath(rawPath)
    const found = this.entries.get(safePath)
    if (!found) return null
    return this.buildHandle(found)
  }

  private buildHandle(entry: StoredEntry): LocalFileHandle {
    return createHandle(
      { ...entry.meta },
      async (options = {}) => {
        await this.ensureIndexLoaded()
        const current = this.entries.get(entry.meta.path)
        if (!current) throw new FileWorkspaceError('UNAVAILABLE', `File "${entry.meta.path}" was removed.`)
        if (!OPAQUE_BLOB_NAME_RE.test(current.opaqueName)) {
          throw new FileWorkspaceError('CORRUPT_FILE', 'Invalid opaque OPFS blob reference.')
        }
        const fh = await this.blobsDir.getFileHandle(current.opaqueName)
        const blob = await fh.getFile()
        if (typeof blob.stream === 'function') {
          return blob.stream() as ReadableStream<Uint8Array>
        }
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? SHA256_CHUNK_BYTES, 256 * 1024))
        return makeReadableStreamFromBytes(bytes, chunkBytes)
      },
      () => this.stat(entry.meta.path),
      this.maxFileBytes,
    )
  }

  async importFile(
    rawPath: string,
    source: WorkspaceWriteSource,
    options: { mime?: string; maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<LocalFileHandle> {
    await this.ensureIndexLoaded()
    const safePath = sanitizeRelativePath(rawPath)
    const fileCap = Math.min(options.maxBytes ?? this.maxFileBytes, this.maxFileBytes)
    const existing = this.entries.get(safePath)
    const baseUsage = this.totalBytes() - (existing?.meta.sizeBytes ?? 0)
    if (baseUsage >= this.maxTotalBytes) {
      throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
    }

    const fallbackMime = typeof source === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream'
    const mime = validateMime(options.mime, safePath, fallbackMime)
    const byteSource: StreamByteSource = typeof source === 'string' ? utf8Encoder.encode(source) : source
    const knownSize =
      byteSource instanceof Uint8Array ? byteSource.byteLength : isBlobLike(byteSource) ? byteSource.size : null
    if (knownSize !== null) {
      if (knownSize > fileCap) {
        throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${fileCap} byte limit.`)
      }
      if (baseUsage + knownSize > this.maxTotalBytes) {
        throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
      }
    }

    const opaqueName = newOpaqueBlobName()
    const fh = await this.blobsDir.getFileHandle(opaqueName, { create: true })
    const writable = await fh.createWritable()
    const hasher = new IncrementalSha256()
    let sizeBytes = 0

    try {
      for await (const chunk of iterateByteChunks(byteSource, SHA256_CHUNK_BYTES, options.signal)) {
        sizeBytes += chunk.byteLength
        if (sizeBytes > fileCap) {
          throw new FileWorkspaceError('TOO_LARGE', `File exceeds ${fileCap} byte limit.`)
        }
        if (baseUsage + sizeBytes > this.maxTotalBytes) {
          throw new FileWorkspaceError('QUOTA_EXCEEDED', `Workspace quota of ${this.maxTotalBytes} bytes exceeded.`)
        }
        hasher.update(chunk)
        await writable.write(chunk)
      }
      await writable.close()
    } catch (error) {
      await writable.abort?.(error).catch(() => {})
      await this.blobsDir.removeEntry(opaqueName).catch(() => {})
      throw error
    }

    const entry: StoredEntry = {
      opaqueName,
      meta: {
        path: safePath,
        name: basenameOf(safePath),
        mime,
        sizeBytes,
        sha256: hasher.digestHex(),
        kind: inferKind(safePath, mime),
        updatedAt: Date.now(),
      },
    }
    this.entries.set(safePath, entry)
    try {
      await this.saveIndex()
    } catch (error) {
      if (existing) this.entries.set(safePath, existing)
      else this.entries.delete(safePath)
      await this.blobsDir.removeEntry(opaqueName).catch(() => {})
      throw error
    }
    if (existing) {
      await this.blobsDir.removeEntry(existing.opaqueName).catch(() => {})
    }
    return this.buildHandle(entry)
  }

  async writeText(
    path: string,
    content: string,
    options: { mime?: string; maxBytes?: number } = {},
  ): Promise<LocalFileHandle> {
    if (typeof content !== 'string') {
      throw new FileWorkspaceError('INVALID_STATE', 'writeText content must be a string.')
    }
    return this.importFile(path, content, {
      mime: options.mime ?? inferMime(sanitizeRelativePath(path), 'text/plain; charset=utf-8'),
      maxBytes: options.maxBytes,
    })
  }

  async readText(
    rawPath: string,
    options: { maxBytes?: number; rejectControlChars?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | null> {
    const handle = await this.open(rawPath)
    if (!handle) return null
    return handle.readText(options)
  }

  async exportBytes(
    rawPath: string,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<{ bytes: Uint8Array; meta: LocalFileMeta } | null> {
    const handle = await this.open(rawPath)
    if (!handle) return null
    const bytes = await handle.readBytes(options)
    return { bytes, meta: await handle.stat() }
  }

  async remove(rawPath: string): Promise<boolean> {
    await this.ensureIndexLoaded()
    const safePath = sanitizeRelativePath(rawPath)
    const existing = this.entries.get(safePath)
    if (!existing) return false
    this.entries.delete(safePath)
    await this.saveIndex()
    await this.blobsDir.removeEntry(existing.opaqueName).catch(() => {})
    return true
  }

  async clear(): Promise<void> {
    await this.ensureIndexLoaded()
    const oldNames = Array.from(this.entries.values()).map(e => e.opaqueName)
    this.entries.clear()
    await this.saveIndex()
    for (const name of oldNames) {
      await this.blobsDir.removeEntry(name).catch(() => {})
    }
  }

  async usage(): Promise<{ fileCount: number; totalBytes: number; maxTotalBytes: number }> {
    await this.ensureIndexLoaded()
    return {
      fileCount: this.entries.size,
      totalBytes: this.totalBytes(),
      maxTotalBytes: this.maxTotalBytes,
    }
  }
}

/**
 * Creates a local-first `FileWorkspace` backed by Origin Private File System (OPFS) when
 * available, falling back seamlessly to an isolated in-memory workspace when OPFS is absent
 * or blocked (e.g. Node/tests or private browsing modes).
 */
export async function createOpfsOrMemoryWorkspace(
  options: CreateWorkspaceOptions = {},
): Promise<FileWorkspace> {
  const namespace = sanitizeFilename(options.namespace ?? 'default')
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_WORKSPACE_MAX_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_WORKSPACE_MAX_TOTAL_BYTES
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new FileWorkspaceError('INVALID_STATE', 'maxFileBytes must be a positive integer.')
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < maxFileBytes) {
    throw new FileWorkspaceError('INVALID_STATE', 'maxTotalBytes must be >= maxFileBytes.')
  }

  const preferred = options.preferredBackend ?? 'auto'
  if (preferred !== 'memory') {
    let root: OpfsDirectoryHandleLike | null = options.opfsRoot ?? null
    if (!root) {
      const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsDirectoryHandleLike> } } })
        .navigator?.storage
      if (typeof storage?.getDirectory === 'function') {
        try {
          root = await storage.getDirectory()
        } catch (error) {
          if (preferred === 'opfs') {
            throw new FileWorkspaceError('UNAVAILABLE', 'OPFS storage directory is unavailable.', { cause: error })
          }
          root = null
        }
      } else if (preferred === 'opfs') {
        throw new FileWorkspaceError('UNAVAILABLE', 'OPFS storage is not supported in this runtime.')
      }
    }

    if (root) {
      try {
        const workspacesDir = await root.getDirectoryHandle('fioly-workspaces', { create: true })
        const nsDir = await workspacesDir.getDirectoryHandle(namespace, { create: true })
        const blobsDir = await nsDir.getDirectoryHandle('blobs', { create: true })
        return new OpfsFileWorkspace(namespace, maxFileBytes, maxTotalBytes, nsDir, blobsDir)
      } catch (error) {
        if (preferred === 'opfs') {
          throw new FileWorkspaceError('UNAVAILABLE', 'Failed to initialize OPFS workspace.', { cause: error })
        }
      }
    }
  }

  return new MemoryFileWorkspace(namespace, maxFileBytes, maxTotalBytes)
}
