const { randomUUID } = require('node:crypto')
const { constants } = require('node:fs')
const fsPromises = require('node:fs/promises')
const path = require('node:path')
const { Readable } = require('node:stream')

const DEFAULT_MAX_TEXT_BYTES = 64 * 1024
const DEFAULT_MAX_BINARY_BYTES = 32 * 1024 * 1024
const HARD_MAX_BINARY_BYTES = 256 * 1024 * 1024
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_ACTIVE_LEASES = 32
const TEXT_STREAM_CHUNK_BYTES = 16 * 1024
const BINARY_STREAM_CHUNK_BYTES = 64 * 1024
const DLP_OVERLAP_CHARS = 256

const maxBytes = DEFAULT_MAX_TEXT_BYTES
const maxEntries = 512
const maxFiles = 100
const maxDepth = 5
const textFile = /\.(txt|md|csv|json)$/i
const binaryBusinessFile = /\.(pdf|docx|xlsx|parquet|png|jpe?g|webp|wav|mp3|webm|m4a)$/i
const sensitiveName = /密码|口令|密钥|令牌|凭据|私钥|助记词|password|passwd|passcode|secret|credential|token|cookie|keychain|wallet|id[_-](rsa|dsa|ecdsa|ed25519)|(?:api|access|private)[ _-]?key/i
const keyFile = /(?:^|[ ._-])(?:env|keys?|pem|pfx|p12|kdbx|netrc|auth|oauth|kubeconfig)(?:[ ._-]|$)/i
const secretField = /(?:密码|口令|密钥|令牌|凭据|私钥|助记词|password|passwd|passcode|secret|credential|token|cookie|authorization|(?:api|access|private)[ _-]?key)["']?\s*[:=]/i
const secretValue = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{16,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|\bbearer\s+\S+/i
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

const MIME_BY_EXTENSION = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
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

class WorkspaceLeaseError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorkspaceLeaseError'
    this.code = code
  }
}

const activeLeases = new Map()
const expiredLeaseIds = new Set()
const MAX_TRACKED_EXPIRED_LEASES = 256

function markLeaseExpired(id, record) {
  record.revoked = true
  record.abortController.abort(new WorkspaceLeaseError('LEASE_EXPIRED', '工作区授权已过期'))
  activeLeases.delete(id)
  if (expiredLeaseIds.size >= MAX_TRACKED_EXPIRED_LEASES) {
    const oldest = expiredLeaseIds.values().next().value
    if (oldest !== undefined) expiredLeaseIds.delete(oldest)
  }
  expiredLeaseIds.add(id)
}

function allowedName(name) {
  const normalized = name.normalize('NFKC')
  return !!normalized && normalized === normalized.trim() && !normalized.startsWith('.') && !normalized.endsWith('.') &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|~]/u.test(normalized) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(normalized) &&
    !sensitiveName.test(normalized) && !keyFile.test(normalized) && !normalized.toLowerCase().endsWith('.asar')
}

function classifyExtension(name) {
  if (textFile.test(name)) return 'text'
  if (binaryBusinessFile.test(name)) return 'binary'
  return null
}

function mimeForName(name) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return 'application/octet-stream'
  const ext = name.slice(dot + 1).toLowerCase()
  return MIME_BY_EXTENSION[ext] || 'application/octet-stream'
}

function unavailable() {
  return new Error('无法读取，请选择授权文件夹内的非敏感 UTF-8 文本（TXT、MD、CSV、JSON，最多 64 KiB）')
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function combineSignals(left, right) {
  if (left && right) return AbortSignal.any([left, right])
  return left || right || new AbortController().signal
}

function pruneExpiredLeases() {
  for (const [id, record] of activeLeases.entries()) {
    if (record.revoked) {
      activeLeases.delete(id)
    } else if (record.now() >= record.expiresAt) {
      markLeaseExpired(id, record)
    }
  }
}

function resolveAccessContext(target, options = {}) {
  const isLeaseRef =
    typeof target === 'string' ||
    (target && typeof target === 'object' && typeof target.leaseId === 'string' && !target.stat)

  if (isLeaseRef) {
    const leaseId = typeof target === 'string' ? target : target.leaseId
    const record = activeLeases.get(leaseId)
    if (!record) {
      if (expiredLeaseIds.has(leaseId)) {
        throw new WorkspaceLeaseError('LEASE_EXPIRED', '工作区授权已过期')
      }
      throw new WorkspaceLeaseError('LEASE_REVOKED', '工作区授权不存在或已撤销')
    }
    if (record.revoked) {
      activeLeases.delete(leaseId)
      throw new WorkspaceLeaseError('LEASE_REVOKED', '工作区授权已撤销')
    }
    if (record.now() >= record.expiresAt) {
      markLeaseExpired(leaseId, record)
      throw new WorkspaceLeaseError('LEASE_EXPIRED', '工作区授权已过期')
    }
    const maxTextCap = Math.min(
      record.maxTextBytes,
      options.maxTextBytes ?? record.maxTextBytes,
    )
    const maxBinaryCap = Math.min(
      record.maxBytes,
      options.maxBytes ?? record.maxBytes,
    )
    const allowBinaryMeta =
      options.allowBinaryMeta !== undefined
        ? Boolean(options.allowBinaryMeta) && record.allowBinaryMeta
        : record.allowBinaryMeta
    return {
      folder: record.folder,
      lease: record,
      allowBinaryMeta,
      maxTextBytes: maxTextCap,
      maxBinaryBytes: maxBinaryCap,
      checkActive() {
        if (record.revoked || !activeLeases.has(record.leaseId)) {
          if (expiredLeaseIds.has(record.leaseId)) {
            throw new WorkspaceLeaseError('LEASE_EXPIRED', '工作区授权已过期')
          }
          throw new WorkspaceLeaseError('LEASE_REVOKED', '工作区授权已撤销')
        }
        if (record.now() >= record.expiresAt) {
          markLeaseExpired(record.leaseId, record)
          throw new WorkspaceLeaseError('LEASE_EXPIRED', '工作区授权已过期')
        }
      },
      signal: combineSignals(options.signal, record.abortController.signal),
    }
  }

  if (!target || typeof target !== 'object' || !target.path || !target.stat) {
    throw unavailable()
  }

  return {
    folder: target,
    lease: null,
    allowBinaryMeta: Boolean(options.allowBinaryMeta),
    maxTextBytes: Math.min(DEFAULT_MAX_TEXT_BYTES, options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES),
    maxBinaryBytes: Math.min(HARD_MAX_BINARY_BYTES, options.maxBytes ?? DEFAULT_MAX_BINARY_BYTES),
    checkActive() {},
    signal: options.signal || new AbortController().signal,
  }
}

async function authorize(selected) {
  try {
    const root = path.resolve(selected)
    if (!allowedName(path.basename(root)) || root.startsWith('\\\\')) throw unavailable()
    if (root.split(path.sep).some(part => /^\.(ssh|gnupg|aws|azure|kube|git)$|\.asar$/i.test(part))) throw unavailable()
    const stat = await fsPromises.lstat(root, { bigint: true })
    if (!stat.isDirectory() || await fsPromises.realpath(root) !== root) throw unavailable()
    return { path: root, stat }
  } catch {
    throw new Error('请选择普通文件夹，避开隐藏目录、链接和敏感目录')
  }
}

async function directory(folder, segments) {
  let dir = folder.path
  const root = await fsPromises.lstat(dir, { bigint: true })
  if (!root.isDirectory() || !sameFile(root, folder.stat)) throw unavailable()
  for (const segment of segments) {
    dir = path.join(dir, segment)
    if (!(await fsPromises.lstat(dir)).isDirectory()) throw unavailable()
  }
  if (await fsPromises.realpath(dir) !== dir) throw unavailable()
  return dir
}

function normalizeSignalOrOptions(signalOrOptions, defaults = {}) {
  if (!signalOrOptions) return { ...defaults }
  if (typeof signalOrOptions.throwIfAborted === 'function') {
    return { ...defaults, signal: signalOrOptions }
  }
  return { ...defaults, ...signalOrOptions }
}

async function statEntryInternal(ctx, relative) {
  ctx.checkActive()
  ctx.signal.throwIfAborted()
  if (typeof relative !== 'string' || !relative || relative.length > 2048) throw unavailable()
  const parts = relative.split('/')
  if (parts.length > maxDepth || !parts.every(allowedName)) throw unavailable()
  const name = parts[parts.length - 1]
  const kind = classifyExtension(name)
  if (!kind) throw unavailable()
  if (kind === 'binary' && !ctx.allowBinaryMeta) throw unavailable()
  const dirParts = parts.slice(0, -1)
  const file = path.join(await directory(ctx.folder, dirParts), name)
  const fileStat = await fsPromises.lstat(file, { bigint: true })
  const sizeCap = BigInt(kind === 'text' ? ctx.maxTextBytes : ctx.maxBinaryBytes)
  if (
    !fileStat.isFile() ||
    fileStat.isSymbolicLink() ||
    fileStat.nlink !== 1n ||
    fileStat.size > sizeCap ||
    (await fsPromises.realpath(file)) !== file
  ) {
    throw unavailable()
  }
  ctx.checkActive()
  ctx.signal.throwIfAborted()
  return {
    file,
    dirParts,
    fileStat,
    meta: {
      path: relative,
      name,
      kind,
      mime: mimeForName(name),
      sizeBytes: Number(fileStat.size),
      mtimeMs: Math.floor(Number(fileStat.mtimeNs) / 1e6),
    },
  }
}

async function stat(target, relative, signalOrOptions) {
  const opts = normalizeSignalOrOptions(signalOrOptions, {
    allowBinaryMeta: true,
  })
  const ctx = resolveAccessContext(target, opts)
  try {
    const resolved = await statEntryInternal(ctx, relative)
    return resolved.meta
  } catch (error) {
    if (error instanceof WorkspaceLeaseError) throw error
    throw unavailable()
  }
}

async function read(target, relative, signalOrOptions) {
  const opts = normalizeSignalOrOptions(signalOrOptions)
  const ctx = resolveAccessContext(target, { ...opts, allowBinaryMeta: false })
  try {
    ctx.checkActive()
    ctx.signal.throwIfAborted()
    const resolved = await statEntryInternal(ctx, relative)
    if (resolved.meta.kind !== 'text') throw unavailable()
    const { file, dirParts, fileStat: before } = resolved
    ctx.checkActive()
    ctx.signal.throwIfAborted()
    const handle = await fsPromises.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      // Verify the opened handle, then stream-read with strict byte cap + UTF-8 + DLP checks.
      const opened = await handle.stat({ bigint: true })
      const maxTextBigInt = BigInt(ctx.maxTextBytes)
      if (!sameFile(before, opened) || opened.nlink !== 1n || opened.size > maxTextBigInt) throw unavailable()
      const expectedBytes = Number(opened.size)
      const chunkBuf = Buffer.alloc(Math.min(TEXT_STREAM_CHUNK_BYTES, Math.max(expectedBytes + 1, 1)))
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let totalRead = 0
      let decoded = ''
      let overlap = ''

      while (true) {
        ctx.checkActive()
        ctx.signal.throwIfAborted()
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null)
        if (bytesRead === 0) break
        totalRead += bytesRead
        if (totalRead > expectedBytes || totalRead > ctx.maxTextBytes) throw unavailable()
        const piece = decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: true })
        if (controlCharacters.test(piece)) throw unavailable()
        const windowText = (overlap + piece).normalize('NFKC')
        if (secretField.test(windowText) || secretValue.test(windowText)) throw unavailable()
        decoded += piece
        overlap = piece.length >= DLP_OVERLAP_CHARS
          ? piece.slice(-DLP_OVERLAP_CHARS)
          : (overlap + piece).slice(-DLP_OVERLAP_CHARS)
      }

      const trailing = decoder.decode()
      if (trailing) {
        if (controlCharacters.test(trailing)) throw unavailable()
        decoded += trailing
      }

      const after = await fsPromises.lstat(file, { bigint: true })
      if (
        totalRead !== expectedBytes ||
        !sameFile(after, opened) ||
        after.nlink !== 1n ||
        after.ctimeNs !== opened.ctimeNs ||
        after.mtimeNs !== opened.mtimeNs
      ) {
        throw unavailable()
      }
      await directory(ctx.folder, dirParts)
      const normalized = decoded.normalize('NFKC')
      if (controlCharacters.test(decoded) || secretField.test(normalized) || secretValue.test(normalized)) {
        throw unavailable()
      }
      ctx.checkActive()
      ctx.signal.throwIfAborted()
      return decoded
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error instanceof WorkspaceLeaseError) throw error
    throw unavailable()
  }
}

async function listEntriesInternal(ctx) {
  const entriesOut = []
  let visited = 0

  async function visit(parts) {
    ctx.checkActive()
    ctx.signal.throwIfAborted()
    const currentDir = await directory(ctx.folder, parts)
    const dirHandle = await fsPromises.opendir(currentDir)
    for await (const entry of dirHandle) {
      ctx.checkActive()
      ctx.signal.throwIfAborted()
      if (++visited > maxEntries || entriesOut.length >= maxFiles) return
      if (!allowedName(entry.name)) continue
      const next = [...parts, entry.name]
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory() && next.length < maxDepth) {
          await visit(next)
          continue
        }
        if (!entry.isFile()) continue
        const kind = classifyExtension(entry.name)
        if (!kind) continue
        if (kind === 'binary' && !ctx.allowBinaryMeta) continue
        const fullPath = path.join(currentDir, entry.name)
        const fileStat = await fsPromises.lstat(fullPath, { bigint: true })
        const sizeCap = BigInt(kind === 'text' ? ctx.maxTextBytes : ctx.maxBinaryBytes)
        if (
          !fileStat.isFile() ||
          fileStat.isSymbolicLink() ||
          fileStat.nlink !== 1n ||
          fileStat.size > sizeCap ||
          (await fsPromises.realpath(fullPath)) !== fullPath
        ) {
          continue
        }
        entriesOut.push({
          path: next.join('/'),
          name: entry.name,
          kind,
          mime: mimeForName(entry.name),
          sizeBytes: Number(fileStat.size),
          mtimeMs: Math.floor(Number(fileStat.mtimeNs) / 1e6),
        })
      } catch (error) {
        if (error instanceof WorkspaceLeaseError) throw error
        ctx.checkActive()
        ctx.signal.throwIfAborted()
      }
    }
  }

  await visit([])
  ctx.checkActive()
  ctx.signal.throwIfAborted()
  entriesOut.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return entriesOut
}

async function list(target, signalOrOptions) {
  const opts = normalizeSignalOrOptions(signalOrOptions)
  const ctx = resolveAccessContext(target, opts)
  try {
    const metas = await listEntriesInternal(ctx)
    return metas.map(entry => entry.path)
  } catch (error) {
    if (error instanceof WorkspaceLeaseError) throw error
    throw unavailable()
  }
}

async function listMeta(target, signalOrOptions) {
  const opts = normalizeSignalOrOptions(signalOrOptions, {
    allowBinaryMeta: true,
  })
  const ctx = resolveAccessContext(target, opts)
  try {
    return await listEntriesInternal(ctx)
  } catch (error) {
    if (error instanceof WorkspaceLeaseError) throw error
    throw unavailable()
  }
}

async function openStream(target, relative, signalOrOptions) {
  const opts = normalizeSignalOrOptions(signalOrOptions, {
    allowBinaryMeta: true,
  })
  const ctx = resolveAccessContext(target, opts)
  const chunkBytes = Math.max(
    4 * 1024,
    Math.min(Number(opts.chunkBytes) || BINARY_STREAM_CHUNK_BYTES, 256 * 1024),
  )

  let handle = null
  try {
    const resolved = await statEntryInternal(ctx, relative)
    const { file, fileStat: before, meta } = resolved
    const maxAllowedBytes = meta.kind === 'text' ? ctx.maxTextBytes : ctx.maxBinaryBytes

    handle = await fsPromises.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = await handle.stat({ bigint: true })
    if (
      !sameFile(before, opened) ||
      opened.nlink !== 1n ||
      opened.size > BigInt(maxAllowedBytes)
    ) {
      throw unavailable()
    }

    const activeHandle = handle
    handle = null // Ownership transferred to Readable stream below.
    let closed = false
    let totalRead = 0
    const expectedSize = Number(opened.size)

    async function closeHandle() {
      if (closed) return
      closed = true
      try {
        await activeHandle.close()
      } catch {
        // Ignore duplicate close errors.
      }
    }

    const stream = new Readable({
      highWaterMark: chunkBytes,
      async read(size) {
        try {
          ctx.checkActive()
          ctx.signal.throwIfAborted()
          const toRead = Math.min(Math.max(size, chunkBytes), BINARY_STREAM_CHUNK_BYTES)
          const buf = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await activeHandle.read(buf, 0, toRead, null)
          if (bytesRead === 0) {
            await closeHandle()
            this.push(null)
            return
          }
          totalRead += bytesRead
          if (totalRead > maxAllowedBytes || totalRead > expectedSize) {
            await closeHandle()
            this.destroy(new Error('文件大小超出读取上限或读取期间发生变化'))
            return
          }
          this.push(buf.subarray(0, bytesRead))
        } catch (error) {
          await closeHandle()
          this.destroy(error instanceof WorkspaceLeaseError ? error : unavailable())
        }
      },
      destroy(error, callback) {
        void closeHandle().finally(() => callback(error))
      },
    })

    const onAbort = () => {
      stream.destroy(
        ctx.lease?.revoked
          ? new WorkspaceLeaseError('LEASE_REVOKED', '工作区授权已撤销')
          : unavailable(),
      )
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    stream.once('close', () => {
      ctx.signal.removeEventListener('abort', onAbort)
    })

    return {
      stream,
      meta,
      close: async () => {
        stream.destroy()
        await closeHandle()
      },
    }
  } catch (error) {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // Ignore close error during failure path.
      }
    }
    if (error instanceof WorkspaceLeaseError) throw error
    throw unavailable()
  }
}

async function createWorkspaceLease({
  rootDir,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  maxBytes: maxBytesOpt,
  maxTextBytes: maxTextBytesOpt,
  allowBinaryMeta = true,
  now = () => Date.now(),
} = {}) {
  pruneExpiredLeases()
  if (activeLeases.size >= MAX_ACTIVE_LEASES) {
    throw new WorkspaceLeaseError('LEASE_LIMIT', `已达到并发工作区授权上限 (${MAX_ACTIVE_LEASES})`)
  }
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new WorkspaceLeaseError('INVALID_LEASE', 'rootDir 不能为空')
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_LEASE_TTL_MS) {
    throw new WorkspaceLeaseError('INVALID_LEASE', `ttlMs 必须在 1..${MAX_LEASE_TTL_MS} 之间`)
  }
  const binaryCap =
    maxBytesOpt !== undefined
      ? Math.floor(Number(maxBytesOpt))
      : DEFAULT_MAX_BINARY_BYTES
  if (!Number.isSafeInteger(binaryCap) || binaryCap <= 0 || binaryCap > HARD_MAX_BINARY_BYTES) {
    throw new WorkspaceLeaseError('INVALID_LEASE', `maxBytes 必须在 1..${HARD_MAX_BINARY_BYTES} 之间`)
  }
  const textCap =
    maxTextBytesOpt !== undefined
      ? Math.floor(Number(maxTextBytesOpt))
      : Math.min(DEFAULT_MAX_TEXT_BYTES, binaryCap)
  if (!Number.isSafeInteger(textCap) || textCap <= 0 || textCap > DEFAULT_MAX_TEXT_BYTES) {
    throw new WorkspaceLeaseError('INVALID_LEASE', `maxTextBytes 必须在 1..${DEFAULT_MAX_TEXT_BYTES} 之间`)
  }

  const folder = await authorize(rootDir)
  const createdAt = now()
  const expiresAt = createdAt + Math.floor(ttlMs)
  const leaseId = `lease_${randomUUID()}`
  const record = {
    leaseId,
    folder,
    rootDir: folder.path,
    createdAt,
    expiresAt,
    revoked: false,
    maxBytes: binaryCap,
    maxTextBytes: textCap,
    allowBinaryMeta: Boolean(allowBinaryMeta),
    abortController: new AbortController(),
    now,
  }
  activeLeases.set(leaseId, record)

  return {
    leaseId,
    rootDir: folder.path,
    createdAt,
    expiresAt,
    maxBytes: binaryCap,
    maxTextBytes: textCap,
    allowBinaryMeta: record.allowBinaryMeta,
    isActive: () => !record.revoked && activeLeases.has(leaseId) && record.now() < record.expiresAt,
    revoke: () => revokeLease(leaseId),
    list: signalOrOptions => list(leaseId, signalOrOptions),
    listMeta: signalOrOptions => listMeta(leaseId, signalOrOptions),
    stat: (relative, signalOrOptions) => stat(leaseId, relative, signalOrOptions),
    read: (relative, signalOrOptions) => read(leaseId, relative, signalOrOptions),
    readText: (relative, signalOrOptions) => read(leaseId, relative, signalOrOptions),
    openStream: (relative, signalOrOptions) => openStream(leaseId, relative, signalOrOptions),
  }
}

function revokeLease(leaseId) {
  const record = activeLeases.get(leaseId)
  if (!record) return false
  record.revoked = true
  record.abortController.abort(new WorkspaceLeaseError('LEASE_REVOKED', '工作区授权已撤销'))
  activeLeases.delete(leaseId)
  return true
}

function getWorkspaceLease(leaseId) {
  pruneExpiredLeases()
  const record = activeLeases.get(leaseId)
  if (!record) return null
  return {
    leaseId: record.leaseId,
    rootDir: record.rootDir,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    maxBytes: record.maxBytes,
    maxTextBytes: record.maxTextBytes,
    allowBinaryMeta: record.allowBinaryMeta,
  }
}

function listWorkspaceLeases() {
  pruneExpiredLeases()
  return Array.from(activeLeases.values()).map(record => ({
    leaseId: record.leaseId,
    rootDir: record.rootDir,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    maxBytes: record.maxBytes,
    maxTextBytes: record.maxTextBytes,
    allowBinaryMeta: record.allowBinaryMeta,
  }))
}

function revokeAllLeases() {
  const ids = Array.from(activeLeases.keys())
  for (const id of ids) revokeLease(id)
  expiredLeaseIds.clear()
}

module.exports = {
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_BINARY_BYTES,
  DEFAULT_MAX_TEXT_BYTES,
  MAX_ACTIVE_LEASES,
  WorkspaceLeaseError,
  authorize,
  createWorkspaceLease,
  getWorkspaceLease,
  list,
  listMeta,
  listWorkspaceLeases,
  maxBytes,
  openStream,
  read,
  readText: read,
  revokeAllLeases,
  revokeLease,
  stat,
}
