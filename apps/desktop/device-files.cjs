const { constants } = require('node:fs')
const { lstat, open, opendir, realpath } = require('node:fs/promises')
const path = require('node:path')

const maxBytes = 64 * 1024
const maxEntries = 512
const maxFiles = 100
const maxDepth = 5
const textFile = /\.(txt|md|csv|json)$/i
const sensitiveName = /密码|口令|密钥|令牌|凭据|私钥|助记词|password|passwd|passcode|secret|credential|token|cookie|keychain|wallet|id[_-](rsa|dsa|ecdsa|ed25519)|(?:api|access|private)[ _-]?key/i
const keyFile = /(?:^|[ ._-])(?:env|keys?|pem|pfx|p12|kdbx|netrc|auth|oauth|kubeconfig)(?:[ ._-]|$)/i
const secretField = /(?:密码|口令|密钥|令牌|凭据|私钥|助记词|password|passwd|passcode|secret|credential|token|cookie|authorization|(?:api|access|private)[ _-]?key)["']?\s*[:=]/i
const secretValue = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{16,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|\bbearer\s+\S+/i
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

function allowedName(name) {
  const normalized = name.normalize('NFKC')
  return !!normalized && normalized === normalized.trim() && !normalized.startsWith('.') && !normalized.endsWith('.') &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|~]/u.test(normalized) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(normalized) &&
    !sensitiveName.test(normalized) && !keyFile.test(normalized) && !normalized.toLowerCase().endsWith('.asar')
}

function unavailable() {
  return new Error('无法读取，请选择授权文件夹内的非敏感 UTF-8 文本（TXT、MD、CSV、JSON，最多 64 KiB）')
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

async function authorize(selected) {
  try {
    const root = path.resolve(selected)
    if (!allowedName(path.basename(root)) || root.startsWith('\\\\')) throw unavailable()
    if (root.split(path.sep).some(part => /^\.(ssh|gnupg|aws|azure|kube|git)$|\.asar$/i.test(part))) throw unavailable()
    const stat = await lstat(root, { bigint: true })
    if (!stat.isDirectory() || await realpath(root) !== root) throw unavailable()
    return { path: root, stat }
  } catch {
    throw new Error('请选择普通文件夹，避开隐藏目录、链接和敏感目录')
  }
}

async function directory(folder, segments) {
  let dir = folder.path
  const root = await lstat(dir, { bigint: true })
  if (!root.isDirectory() || !sameFile(root, folder.stat)) throw unavailable()
  for (const segment of segments) {
    dir = path.join(dir, segment)
    if (!(await lstat(dir)).isDirectory()) throw unavailable()
  }
  if (await realpath(dir) !== dir) throw unavailable()
  return dir
}

async function read(folder, relative, signal) {
  try {
    signal.throwIfAborted()
    if (!folder || typeof relative !== 'string' || relative.length > 2048) throw unavailable()
    const parts = relative.split('/')
    if (parts.length > maxDepth || !parts.every(allowedName) || !textFile.test(relative)) throw unavailable()
    const name = parts.pop()
    const file = path.join(await directory(folder, parts), name)
    const before = await lstat(file, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > maxBytes || await realpath(file) !== file) throw unavailable()
    signal.throwIfAborted()
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      // Verify the opened handle, then bound the read even if the file grows after stat.
      const opened = await handle.stat({ bigint: true })
      if (!sameFile(before, opened) || opened.nlink !== 1n || opened.size > maxBytes) throw unavailable()
      const buffer = Buffer.alloc(Number(opened.size) + 1)
      const { bytesRead } = await handle.read(buffer)
      const after = await lstat(file, { bigint: true })
      if (bytesRead !== Number(opened.size) || !sameFile(after, opened) || after.nlink !== 1n ||
          after.ctimeNs !== opened.ctimeNs || after.mtimeNs !== opened.mtimeNs) throw unavailable()
      await directory(folder, parts)
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
      const normalized = content.normalize('NFKC')
      if (controlCharacters.test(content) || secretField.test(normalized) || secretValue.test(normalized)) throw unavailable()
      return content
    } finally {
      await handle.close()
      signal.throwIfAborted()
    }
  } catch {
    throw unavailable()
  }
}

async function list(folder, signal) {
  const files = []
  let visited = 0
  async function visit(parts) {
    signal.throwIfAborted()
    const entries = await opendir(await directory(folder, parts))
    for await (const entry of entries) {
      signal.throwIfAborted()
      if (++visited > maxEntries || files.length >= maxFiles) return
      if (!allowedName(entry.name)) continue
      const next = [...parts, entry.name]
      try {
        if (entry.isDirectory() && next.length < maxDepth) await visit(next)
        if (entry.isFile() && textFile.test(entry.name)) {
          const relative = next.join('/')
          await read(folder, relative, signal)
          files.push(relative)
        }
      } catch {
        // Unreadable, changed and sensitive entries must not appear in the preview.
        signal.throwIfAborted()
      }
    }
  }
  try {
    if (!folder) throw unavailable()
    await visit([])
    signal.throwIfAborted()
    return files.sort()
  } catch {
    throw unavailable()
  }
}

module.exports = { authorize, list, read }
