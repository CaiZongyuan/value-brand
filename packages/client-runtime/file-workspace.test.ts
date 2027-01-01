import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import {
  boundedReadText,
  createOpfsOrMemoryWorkspace,
  detectCapabilities,
  FileWorkspaceError,
  IncrementalSha256,
  sanitizeFilename,
  sanitizeRelativePath,
  SHA256_CHUNK_BYTES,
  streamSha256,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsWritableStreamLike,
} from './file-workspace.ts'

function nodeSha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function webCryptoSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function makeMockOpfsRoot() {
  class MockDir implements OpfsDirectoryHandleLike {
    readonly dirs = new Map<string, MockDir>()
    readonly files = new Map<string, Uint8Array>()
    readonly getFileCalls: string[] = []

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandleLike> {
      let dir = this.dirs.get(name)
      if (!dir) {
        if (!options?.create) throw new Error(`Directory not found: ${name}`)
        dir = new MockDir()
        this.dirs.set(name, dir)
      }
      return dir
    }

    async getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike> {
      if (!this.files.has(name)) {
        if (!options?.create) throw new Error(`File not found: ${name}`)
        this.files.set(name, new Uint8Array(0))
      }
      const dir = this
      return {
        async getFile(): Promise<Blob> {
          dir.getFileCalls.push(name)
          const raw = dir.files.get(name)
          if (!raw) throw new Error(`File missing: ${name}`)
          return new Blob([new Uint8Array(raw)])
        },
        async createWritable(): Promise<OpfsWritableStreamLike> {
          const chunks: Uint8Array[] = []
          let closed = false
          return {
            async write(data: Uint8Array | string) {
              if (closed) throw new Error('Writable closed')
              chunks.push(typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data))
            },
            async close() {
              closed = true
              const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
              const merged = new Uint8Array(total)
              let pos = 0
              for (const c of chunks) {
                merged.set(c, pos)
                pos += c.byteLength
              }
              dir.files.set(name, merged)
            },
            async abort() {
              closed = true
            },
          }
        },
      }
    }

    async removeEntry(name: string): Promise<void> {
      this.files.delete(name)
      this.dirs.delete(name)
    }
  }

  return new MockDir()
}

describe('IncrementalSha256 & streamSha256', () => {
  test('matches Node crypto and WebCrypto byte-for-byte across empty, boundary, and multi-chunk random streams', async () => {
    // FIPS 180-4 empty & block boundary sizes (55, 56, 63, 64, 65, 128, 64 KiB + odd tail, 250 KiB)
    const sizes = [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 129, SHA256_CHUNK_BYTES, SHA256_CHUNK_BYTES + 13, 250_007]

    for (const size of sizes) {
      const payload = size === 0 ? new Uint8Array(0) : new Uint8Array(randomBytes(size))
      const expectedNode = nodeSha256(payload)
      const expectedWeb = await webCryptoSha256(payload)
      expect(expectedNode).toBe(expectedWeb)

      // Feed through a ReadableStream with irregular chunk sizes (including chunks > 64 KiB and tiny 17-byte chunks)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let offset = 0
          const pattern = [17, 1024, 90_000, 63, 64, 65_537, 5]
          let step = 0
          while (offset < payload.byteLength) {
            const take = pattern[step++ % pattern.length]
            // Use subarray with non-zero byteOffset to verify offset handling!
            controller.enqueue(payload.subarray(offset, Math.min(offset + take, payload.byteLength)))
            offset += take
          }
          controller.close()
        },
      })

      const streamed = await streamSha256(stream)
      expect(streamed.digest).toBe(expectedNode)
      expect(streamed.bytesHashed).toBe(size)
    }
  })

  test('supports save()/load() resumable state across JSON round-trips and misaligned split points', async () => {
    const total = new Uint8Array(randomBytes(210_019))
    const expected = nodeSha256(total)

    // Split at arbitrary non-block-aligned offsets (not multiples of 64 or 64 KiB!)
    const split1 = 37_111
    const split2 = 149_003

    const part1 = total.subarray(0, split1)
    const part2 = total.subarray(split1, split2)
    const part3 = total.subarray(split2)

    const h1 = new IncrementalSha256()
    h1.update(part1)
    const saved1 = JSON.parse(JSON.stringify(h1.save()))

    const h2 = IncrementalSha256.load(saved1)
    h2.update(part2)
    const saved2 = JSON.parse(JSON.stringify(h2.save()))

    // Finish via streamSha256(..., { resumeState })
    const tailStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part3)
        controller.close()
      },
    })
    const finalRes = await streamSha256(tailStream, { resumeState: saved2 })
    expect(finalRes.digest).toBe(expected)
    expect(finalRes.bytesHashed).toBe(total.byteLength)

    // Also test capturing checkpoint inside onProgress!
    let capturedCheckpoint = null as ReturnType<IncrementalSha256['save']> | null
    const abortCtrl = new AbortController()
    const fullStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(total)
        controller.close()
      },
    })
    await expect(
      streamSha256(fullStream, {
        signal: abortCtrl.signal,
        onProgress({ bytesHashed, saveState }) {
          if (bytesHashed >= SHA256_CHUNK_BYTES && !capturedCheckpoint) {
            capturedCheckpoint = saveState()
            abortCtrl.abort()
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' })

    expect(capturedCheckpoint).not.toBeNull()
    const resumed = await streamSha256(total.subarray(capturedCheckpoint!.totalBytes), {
      resumeState: capturedCheckpoint!,
    })
    expect(resumed.digest).toBe(expected)
    expect(resumed.bytesHashed).toBe(total.byteLength)

    // Reject corrupted saved state
    expect(() =>
      IncrementalSha256.load({
        ...saved1,
        totalBytes: saved1.totalBytes + 1,
      }),
    ).toThrow(FileWorkspaceError)
  })

  test('enforces maxBytes mid-stream without consuming entire source', async () => {
    let chunksPulled = 0
    let cancelled = false
    const hugeStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksPulled++
          controller.enqueue(new Uint8Array(SHA256_CHUNK_BYTES))
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    await expect(
      streamSha256(hugeStream, { maxBytes: 100_000 }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' })
    expect(chunksPulled).toBe(2)
    expect(cancelled).toBe(true)
  })
})

describe('sanitizeFilename, sanitizeRelativePath & boundedReadText', () => {
  test('blocks Windows reserved names, UNC, NUL, .., BiDi, ADS, and NFKC compatibility tricks', () => {
    const maliciousFilenames = [
      '',
      ' ',
      '.',
      '..',
      '.hidden',
      'trailing.',
      'trailing ',
      ' leading',
      'a/b.txt',
      'a\\b.txt',
      '\\\\server\\share',
      '\\\\?\\C:\\Windows\\win.ini',
      'C:file.txt',
      'file.txt:Zone.Identifier',
      'bad\0name.txt',
      'ctrl\x07.txt',
      'rtlo\u202Egpj.exe',
      'CON',
      'con.txt',
      'PRN',
      'AUX.md',
      'NUL.json',
      'COM0',
      'com1.csv',
      'LPT9.pdf',
      'app.asar',
      // NFKC tricks!
      '\uFF0E\uFF0E', // fullwidth ".."
      'dir\uFF0Ffile.txt', // fullwidth "/"
      '\uFF3C\uFF3Cserver\uFF3Cshare', // fullwidth "\\"
      'COM\u00B9.txt', // superscript "1" -> COM1.txt
      'LPT\u00B2', // superscript "2" -> LPT2
      'NUL\uFF0Etxt', // fullwidth "." -> NUL.txt
      'file\uFF1Aads.txt', // fullwidth ":" -> file:ads.txt
      'a'.repeat(256),
    ]
    for (const bad of maliciousFilenames) {
      expect(() => sanitizeFilename(bad), `Expected sanitizeFilename to block: ${JSON.stringify(bad)}`).toThrow(
        FileWorkspaceError,
      )
    }

    // Valid ASCII & Unicode filenames succeed
    expect(sanitizeFilename('Q1-report_2027.pdf')).toBe('Q1-report_2027.pdf')
    expect(sanitizeFilename('会议纪要 (最终版).md')).toBe('会议纪要 (最终版).md')

    // Relative paths
    expect(sanitizeRelativePath('exports/2027/财务报表.xlsx')).toBe('exports/2027/财务报表.xlsx')
    for (const badPath of [
      '/abs/path.txt',
      'exports/',
      'exports/../secret.txt',
      'exports/\uFF0E\uFF0E/secret.txt',
      'exports/CON.txt',
      'exports\\win.txt',
      'a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q.txt', // depth 17 > 16
    ]) {
      expect(() => sanitizeRelativePath(badPath), `Expected sanitizeRelativePath to block: ${badPath}`).toThrow(
        FileWorkspaceError,
      )
    }
  })

  test('boundedReadText enforces mid-stream byte cap, fatal UTF-8, and control-char checks', async () => {
    const okText = 'Hello 世界\nLine 2\tOK'
    expect(await boundedReadText(new TextEncoder().encode(okText), { rejectControlChars: true })).toBe(okText)

    await expect(
      boundedReadText(new TextEncoder().encode('x'.repeat(100)), { maxBytes: 50 }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' })

    await expect(
      boundedReadText(new Uint8Array([0xff, 0xfe])),
    ).rejects.toMatchObject({ code: 'INVALID_UTF8' })

    await expect(
      boundedReadText(new Uint8Array([0x61, 0x00, 0x62]), { rejectControlChars: true }),
    ).rejects.toMatchObject({ code: 'CONTROL_CHARS' })
  })
})

describe('detectCapabilities & createOpfsOrMemoryWorkspace', () => {
  test('detectCapabilities reports runtime environment capabilities accurately', () => {
    const nodeCaps = detectCapabilities({ crypto: globalThis.crypto })
    expect(nodeCaps.platform).toBe('node')
    expect(nodeCaps.opfs).toBe(false)
    expect(nodeCaps.readableStream).toBe(true)
    expect(nodeCaps.webCryptoSha256).toBe(true)

    const webOpfsCaps = detectCapabilities({
      window: { showOpenFilePicker: () => {}, showDirectoryPicker: () => {} },
      navigator: { storage: { getDirectory: async () => ({}) } },
      crypto: globalThis.crypto,
    })
    expect(webOpfsCaps.platform).toBe('web')
    expect(webOpfsCaps.opfs).toBe(true)
    expect(webOpfsCaps.fileSystemAccessPicker).toBe(true)
    expect(webOpfsCaps.directoryPicker).toBe(true)

    const desktopCaps = detectCapabilities({
      window: {
        fiolyAppData: { filesWrite: () => {} },
        vivianDevice: { listFolder: () => {} },
      },
      navigator: {},
      crypto: globalThis.crypto,
    })
    expect(desktopCaps.platform).toBe('desktop')
    expect(desktopCaps.nativeAppFiles).toBe(true)
    expect(desktopCaps.desktopDeviceFiles).toBe(true)

    const androidCaps = detectCapabilities({
      window: { Capacitor: { getPlatform: () => 'android', Plugins: { FiolyAppData: {} } } },
      navigator: {},
      crypto: globalThis.crypto,
    })
    expect(androidCaps.platform).toBe('android')
    expect(androidCaps.nativeAppFiles).toBe(true)
  })

  test('OPFS workspace stores opaque blobs, lists metadata without reading bodies, enforces quotas, and cleans up', async () => {
    const mockRoot = makeMockOpfsRoot()
    const ws = await createOpfsOrMemoryWorkspace({
      namespace: 'app-docs',
      preferredBackend: 'opfs',
      opfsRoot: mockRoot,
      maxFileBytes: 128 * 1024,
      maxTotalBytes: 200 * 1024,
    })
    expect(ws.backend).toBe('opfs')

    const pdfBytes = new Uint8Array(randomBytes(80 * 1024))
    const pdfStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(pdfBytes.subarray(0, 30_000))
        controller.enqueue(pdfBytes.subarray(30_000))
        controller.close()
      },
    })
    const pdfHandle = await ws.importFile('reports/q1.pdf', pdfStream)
    expect(pdfHandle.kind).toBe('binary')
    expect(pdfHandle.mime).toBe('application/pdf')
    expect(pdfHandle.sizeBytes).toBe(pdfBytes.byteLength)
    expect(pdfHandle.sha256).toBe(nodeSha256(pdfBytes))

    const noteHandle = await ws.writeText('notes/summary.md', '# Hello OPFS')
    expect(noteHandle.kind).toBe('text')
    expect(await ws.readText('notes/summary.md')).toBe('# Hello OPFS')

    // Confirm OPFS blobs dir stores ONLY opaque UUID .blob names (never user paths!)
    const blobsDir = mockRoot.dirs.get('fioly-workspaces')!.dirs.get('app-docs')!.dirs.get('blobs')!
    expect(blobsDir.files.size).toBe(2)
    for (const key of blobsDir.files.keys()) {
      expect(key).toMatch(/^[a-f0-9-]{36}\.blob$/)
    }

    // list() reads ONLY index metadata, NEVER reads any blob file!
    blobsDir.getFileCalls.length = 0
    const listed = await ws.list()
    expect(listed.map(m => m.path)).toEqual(['notes/summary.md', 'reports/q1.pdf'])
    expect(blobsDir.getFileCalls).toEqual([])

    // Verify streaming hash & byte export match original
    const hashRes = await pdfHandle.computeSha256()
    expect(hashRes.digest).toBe(nodeSha256(pdfBytes))
    const exported = await ws.exportBytes('reports/q1.pdf')
    expect(exported?.bytes).toEqual(pdfBytes)

    // Quota & per-file cap enforcement + zero orphan blobs on rejected writes!
    await expect(ws.importFile('huge.bin', new Uint8Array(129 * 1024))).rejects.toMatchObject({ code: 'TOO_LARGE' })
    await expect(ws.importFile('overflow.bin', new Uint8Array(125 * 1024))).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    })
    expect(blobsDir.files.size).toBe(2)

    // Reopening a second workspace on the same OPFS root recovers persisted index & files!
    const reopened = await createOpfsOrMemoryWorkspace({
      namespace: 'app-docs',
      preferredBackend: 'opfs',
      opfsRoot: mockRoot,
      maxFileBytes: 128 * 1024,
      maxTotalBytes: 200 * 1024,
    })
    expect((await reopened.list()).map(m => m.path)).toEqual(['notes/summary.md', 'reports/q1.pdf'])
    expect(await reopened.readText('notes/summary.md')).toBe('# Hello OPFS')

    // Removal & clear clean up OPFS blobs
    expect(await reopened.remove('notes/summary.md')).toBe(true)
    expect(blobsDir.files.size).toBe(1)
    await reopened.clear()
    expect(blobsDir.files.size).toBe(0)
    expect(await reopened.usage()).toEqual({ fileCount: 0, totalBytes: 0, maxTotalBytes: 200 * 1024 })
  })

  test('falls back cleanly to memory workspace when OPFS is unavailable', async () => {
    const ws = await createOpfsOrMemoryWorkspace({
      namespace: 'fallback-ns',
      preferredBackend: 'auto',
      maxFileBytes: 1024,
      maxTotalBytes: 1500,
    })
    expect(ws.backend).toBe('memory')

    await ws.writeText('docs/a.txt', 'alpha')
    const h = await ws.importFile('docs/b.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    expect(h.kind).toBe('binary')
    expect(h.mime).toBe('image/png')
    expect((await ws.list('docs/')).map(m => m.path)).toEqual(['docs/a.txt', 'docs/b.png'])
    expect(await ws.readText('docs/a.txt')).toBe('alpha')
    expect(await ws.remove('docs/a.txt')).toBe(true)
    expect(await ws.readText('docs/a.txt')).toBeNull()
  })
})
