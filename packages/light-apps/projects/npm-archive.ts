const blockSize = 512
const maxUnpackedBytes = 8 * 1024 * 1024
const maxEntries = 2048
const decoder = new TextDecoder('utf-8', { fatal: true })
const nativeMagic = new Set([
  0x7f454c46, 0x0061736d, // ELF, WebAssembly
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, // Mach-O
])
type Budget = { entries: number; bytes: number }

export async function readLimited(body: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal) {
  let bytes = new Uint8Array(Math.min(64 * 1024, limit))
  let length = 0
  await body.pipeTo(new WritableStream({
    write(chunk) {
      if (chunk.byteLength > limit - length) throw new Error('内容超过大小限制。')
      if (length + chunk.byteLength > bytes.length) {
        const capacity = Math.max(length + chunk.byteLength, bytes.length * 2)
        const next = new Uint8Array(Math.min(capacity, limit))
        next.set(bytes)
        bytes = next
      }
      bytes.set(chunk, length)
      length += chunk.byteLength
    },
  }), { signal })
  return bytes.slice(0, length)
}

function field(header: Uint8Array, start: number, length: number) {
  const bytes = header.subarray(start, start + length)
  const end = bytes.indexOf(0)
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end))
}

function octal(header: Uint8Array, start: number, length: number) {
  const digits = field(header, start, length).trim()
  if (!/^[0-7]+$/.test(digits)) throw new Error('tar 数字字段无效。')
  return parseInt(digits, 8)
}

function filePath(header: Uint8Array, directory: boolean) {
  const name = field(header, 0, 100)
  const prefix = field(header, 345, 155)
  const full = prefix ? prefix + '/' + name : name
  if (directory && (full === 'package/' || full === 'package')) return ''
  const path = full.slice('package/'.length, directory && full.endsWith('/') ? -1 : undefined)
  if (!full.startsWith('package/') || /[\\:?#%\x00-\x1f\x7f]/.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..' || part === 'node_modules')) {
    throw new Error('压缩包包含不安全的路径。')
  }
  return path
}

function isNative(path: string, content: Uint8Array) {
  if (/(^|\/)binding\.gyp$|\.(node|wasm|dll|exe|dylib|so(\.\d+)*|a|o|lib|obj)$/i.test(path)) return true
  if (content.length < 4) return false
  const header = new DataView(content.buffer, content.byteOffset, 4)
  return nativeMagic.has(header.getUint32(0)) || (header.getUint16(0) === 0x4d5a && content.subarray(0, 128).includes(0))
}

function extract(tar: Uint8Array, budget: Budget) {
  const files: Record<string, string> = Object.create(null)
  const seen = new Set<string>()
  let offset = 0
  while (offset + blockSize <= tar.length) {
    const header = tar.subarray(offset, offset + blockSize)
    if (header.every(byte => byte === 0)) {
      if (tar.length - offset < 2 * blockSize || tar.length % blockSize || tar.subarray(offset).some(Boolean)) break
      return files
    }
    if (seen.size >= maxEntries || !budget.entries) throw new Error('压缩包文件数量超过限制。')
    budget.entries--
    // The checksum field itself counts as eight spaces in a tar header.
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0)
    if (sum !== octal(header, 148, 8)) throw new Error('tar 头校验失败。')
    const size = octal(header, 124, 12)
    const type = field(header, 156, 1)
    const directory = type === '5'
    if (type && type !== '0' && !directory) throw new Error('不支持链接或特殊 tar 条目。')
    const path = filePath(header, directory)
    if (seen.has(path)) throw new Error('压缩包包含重复路径。')
    seen.add(path)
    offset += blockSize
    if (offset + size > tar.length || (directory && size)) break
    const content = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / blockSize) * blockSize
    if (directory) continue
    if (isNative(path, content)) throw new Error('不支持原生模块和二进制依赖。')
    if (!/\.(js|cjs|mjs|jsx|ts|tsx|css|json)$/.test(path) || path.endsWith('.d.ts')) continue
    if (size > 2 * 1024 * 1024) throw new Error('单个源码文件超过大小限制。')
    if (content.includes(0)) throw new Error('源码包含二进制内容。')
    files[path] = decoder.decode(content)
  }
  throw new Error('tar 压缩包不完整或格式无效。')
}

export async function unpackPackage(archive: Uint8Array<ArrayBuffer>, budget: Budget, signal: AbortSignal) {
  // Bound each inflate call too: one compressed chunk can expand hundreds of times.
  let offset = 0
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= archive.length) return controller.close()
      controller.enqueue(archive.subarray(offset, offset + 4096))
      offset += 4096
    },
  })
  const output = input.pipeThrough(new DecompressionStream('gzip'))
  const tar = await readLimited(output, Math.min(maxUnpackedBytes, budget.bytes), signal)
  budget.bytes -= tar.byteLength
  return extract(tar, budget)
}
