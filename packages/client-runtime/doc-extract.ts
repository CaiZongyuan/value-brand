import { XMLParser } from 'fast-xml-parser'
import { unzipSync, type UnzipFileInfo } from 'fflate'
import { IncrementalSha256, SHA256_CHUNK_BYTES } from './file-workspace'

export const DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_ZIP_ENTRIES = 2_000
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
export const DEFAULT_MAX_ZIP_COMPRESSION_RATIO = 100
export const DEFAULT_ZIP_RATIO_MIN_BYTES = 64 * 1024
export const DEFAULT_MAX_XML_DEPTH = 40
export const DEFAULT_PDF_SCANNED_THRESHOLD_CHARS = 12
export const DEFAULT_PDF_MAX_PAGES = 500
export const DEFAULT_PDF_CMAP_URL = '/assets/pdfjs/cmaps/'
export const DEFAULT_PDF_WORKER_SRC = '/assets/pdfjs/pdf.worker.min.mjs'
export const DEFAULT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

export type DocumentExtractionStatus = 'READY' | 'SCANNED_NEEDS_OCR' | 'ENCRYPTED'

export type ExtractedDocumentKind =
  | 'pdf'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'text'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'audio'

export type OfficeDocumentKind = 'docx' | 'pptx' | 'xlsx'

export type DocumentExtractErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'TOO_LARGE'
  | 'ZIP_BOMB'
  | 'PATH_TRAVERSAL'
  | 'XML_DEPTH_EXCEEDED'
  | 'XML_INVALID'
  | 'CORRUPT_ARCHIVE'
  | 'CORRUPT_DOCUMENT'
  | 'INVALID_UTF8'
  | 'AUDIO_TRANSCRIBER_REQUIRED'
  | 'ABORTED'
  | 'UPLOAD_FAILED'

export class DocumentExtractError extends Error {
  readonly code: DocumentExtractErrorCode

  constructor(code: DocumentExtractErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DocumentExtractError'
    this.code = code
  }
}

export interface ExtractedPage {
  page: number
  text: string
  heading?: string
}

export interface AudioTranscriptSegment {
  start?: number
  end?: number
  text: string
}

export interface AudioTranscribeResult {
  text: string
  segments?: ReadonlyArray<{ start?: number; end?: number; text: string }>
  lang?: string
}

export type AudioTranscriber = (
  file: File | Blob,
  filename: string,
) => Promise<AudioTranscribeResult>

export interface DocumentExtractionResult {
  kind: ExtractedDocumentKind
  status: DocumentExtractionStatus
  filename: string
  mime: string
  pageCount: number
  pages: ExtractedPage[]
  text: string
  charCount: number
  nonWhitespaceCharCount: number
  warnings: string[]
  segments?: AudioTranscriptSegment[]
  metadata?: Record<string, unknown>
}

export type BinaryDocumentInput = Uint8Array | ArrayBuffer | Blob

export type LocalDocumentInput =
  | File
  | {
      blob: Blob
      filename: string
      mime?: string
    }
  | {
      bytes: Uint8Array | ArrayBuffer
      filename: string
      mime?: string
    }

export interface PdfJsTextItemLike {
  str?: string
  hasEOL?: boolean
  transform?: readonly number[]
  width?: number
}

export interface PdfJsPageLike {
  getTextContent(): Promise<{ items: readonly PdfJsTextItemLike[] }>
  cleanup?(resetStats?: boolean): unknown
}

export interface PdfJsDocumentLike {
  numPages: number
  getPage(pageNumber: number): Promise<PdfJsPageLike>
  cleanup?(keepLoadedFonts?: boolean): Promise<unknown>
  destroy?(): Promise<unknown> | void
}

export interface PdfJsLoadingTaskLike {
  promise: Promise<PdfJsDocumentLike>
  destroy?(): Promise<unknown>
}

export interface PdfJsModuleLike {
  getDocument(params: Record<string, unknown>): PdfJsLoadingTaskLike
  GlobalWorkerOptions?: { workerSrc: string }
  PasswordException?: new (...args: unknown[]) => Error
}

export interface ExtractPdfOptions {
  filename?: string
  cMapUrl?: string
  cMapPacked?: boolean
  workerSrc?: string
  password?: string
  maxPages?: number
  scannedThresholdCharsPerPage?: number
  signal?: AbortSignal
  loadPdfJs?: () => Promise<PdfJsModuleLike>
}

export interface ExtractOfficeOptions {
  filename?: string
  kind?: OfficeDocumentKind
  mime?: string
  maxEntries?: number
  maxTotalUncompressedBytes?: number
  maxCompressionRatio?: number
  ratioCheckMinBytes?: number
  maxXmlDepth?: number
  signal?: AbortSignal
}

export interface ExtractTextOptions {
  filename?: string
  kind?: 'text' | 'markdown' | 'csv' | 'json'
  mime?: string
  maxBytes?: number
  signal?: AbortSignal
}

export interface ExtractDocumentOptions {
  filename?: string
  mime?: string
  cMapUrl?: string
  cMapPacked?: boolean
  workerSrc?: string
  password?: string
  maxBytes?: number
  maxPages?: number
  scannedThresholdCharsPerPage?: number
  maxEntries?: number
  maxTotalUncompressedBytes?: number
  maxCompressionRatio?: number
  ratioCheckMinBytes?: number
  maxXmlDepth?: number
  transcribeAudio?: AudioTranscriber
  useWorker?: boolean
  workerFactory?: () => Worker
  signal?: AbortSignal
  loadPdfJs?: () => Promise<PdfJsModuleLike>
}

export interface DocExtractWorkerRequest {
  id: string
  type: 'extract'
  filename: string
  mime: string
  bytes: ArrayBuffer
  options?: {
    cMapUrl?: string
    cMapPacked?: boolean
    workerSrc?: string
    password?: string
    maxBytes?: number
    maxPages?: number
    scannedThresholdCharsPerPage?: number
    maxEntries?: number
    maxTotalUncompressedBytes?: number
    maxCompressionRatio?: number
    ratioCheckMinBytes?: number
    maxXmlDepth?: number
  }
}

export type DocExtractWorkerResponse =
  | {
      id: string
      type: 'result'
      result: DocumentExtractionResult
    }
  | {
      id: string
      type: 'error'
      code: DocumentExtractErrorCode
      message: string
    }

const EXT_TO_KIND: Record<string, ExtractedDocumentKind> = {
  pdf: 'pdf',
  docx: 'docx',
  pptx: 'pptx',
  xlsx: 'xlsx',
  txt: 'text',
  log: 'text',
  md: 'markdown',
  markdown: 'markdown',
  csv: 'csv',
  tsv: 'csv',
  json: 'json',
  wav: 'audio',
  mp3: 'audio',
  webm: 'audio',
  m4a: 'audio',
  ogg: 'audio',
  flac: 'audio',
  aac: 'audio',
}

const MIME_TO_KIND: Record<string, ExtractedDocumentKind> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'text',
  'text/markdown': 'markdown',
  'text/csv': 'csv',
  'application/json': 'json',
}

const KIND_DEFAULT_MIME: Record<ExtractedDocumentKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  text: 'text/plain; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  audio: 'audio/mpeg',
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DocumentExtractError('ABORTED', 'Document extraction was aborted.', {
      cause: signal.reason,
    })
  }
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions === 'object' &&
    Boolean(process.versions?.node)
  )
}

function countNonWhitespace(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      code !== 32 &&
      code !== 9 &&
      code !== 10 &&
      code !== 13 &&
      code !== 12 &&
      code !== 11 &&
      code !== 0xa0 &&
      code !== 0x3000
    ) {
      count++
    }
  }
  return count
}

function getExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function detectDocumentKind(filename: string, mime?: string): ExtractedDocumentKind | null {
  const ext = getExtension(filename)
  if (ext && EXT_TO_KIND[ext]) return EXT_TO_KIND[ext]
  const cleanMime = (mime ?? '').split(';')[0].trim().toLowerCase()
  if (cleanMime && MIME_TO_KIND[cleanMime]) return MIME_TO_KIND[cleanMime]
  if (cleanMime.startsWith('audio/')) return 'audio'
  if (cleanMime.startsWith('text/')) return 'text'
  return null
}

async function toUint8Array(input: BinaryDocumentInput, signal?: AbortSignal): Promise<Uint8Array> {
  checkAborted(signal)
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    const buf = await input.arrayBuffer()
    checkAborted(signal)
    return new Uint8Array(buf)
  }
  throw new DocumentExtractError('CORRUPT_DOCUMENT', 'Unsupported binary input type.')
}

function isCjkChar(ch: string): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

function isPasswordError(error: unknown, pdfjs?: PdfJsModuleLike): boolean {
  if (!error || typeof error !== 'object') return false
  if (pdfjs?.PasswordException && error instanceof pdfjs.PasswordException) return true
  const rec = error as { name?: unknown; code?: unknown; message?: unknown }
  if (rec.name === 'PasswordException') return true
  if (
    typeof rec.message === 'string' &&
    /password|encrypted/i.test(rec.message) &&
    (rec.code === 1 || rec.code === 2)
  ) {
    return true
  }
  return false
}

async function loadPdfJsModule(workerSrc?: string): Promise<PdfJsModuleLike> {
  if (isNodeRuntime()) {
    // Dynamic path avoids bundling the Node-only legacy PDF.js build into browser output.
    const legacySpecifier = ['pdfjs-dist', 'legacy', 'build', 'pdf.mjs'].join('/')
    return (await import(/* @vite-ignore */ legacySpecifier)) as unknown as PdfJsModuleLike
  }
  const mod = (await import('pdfjs-dist')) as unknown as PdfJsModuleLike
  if (mod.GlobalWorkerOptions && !mod.GlobalWorkerOptions.workerSrc) {
    mod.GlobalWorkerOptions.workerSrc = workerSrc ?? DEFAULT_PDF_WORKER_SRC
  }
  return mod
}

function formatPdfTextItems(items: readonly PdfJsTextItemLike[]): string {
  const lines: string[] = []
  let currentLine = ''
  let lastY: number | null = null

  for (const item of items) {
    const raw = typeof item.str === 'string' ? item.str : ''
    const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
      ? item.transform[5]
      : null

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5 && currentLine.trim().length > 0) {
      lines.push(currentLine.trimEnd())
      currentLine = ''
    }

    if (raw.length > 0) {
      if (currentLine.length > 0) {
        const prevChar = currentLine[currentLine.length - 1]
        const nextChar = raw[0]
        const needSpace =
          !/\s/.test(prevChar) &&
          !/\s/.test(nextChar) &&
          !(isCjkChar(prevChar) && isCjkChar(nextChar))
        if (needSpace) currentLine += ' '
      }
      currentLine += raw
    }

    if (item.hasEOL) {
      lines.push(currentLine.trimEnd())
      currentLine = ''
      lastY = null
    } else if (y !== null) {
      lastY = y
    }
  }

  if (currentLine.trim().length > 0) {
    lines.push(currentLine.trimEnd())
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export async function extractPdfDocument(
  input: BinaryDocumentInput,
  options: ExtractPdfOptions = {},
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const filename = options.filename ?? 'document.pdf'
  const bytes = await toUint8Array(input, options.signal)
  const pdfjs = options.loadPdfJs
    ? await options.loadPdfJs()
    : await loadPdfJsModule(options.workerSrc)
  checkAborted(options.signal)

  const cMapUrl = options.cMapUrl ?? DEFAULT_PDF_CMAP_URL
  const cMapPacked = options.cMapPacked ?? true
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_PDF_MAX_PAGES)
  const scannedThreshold = options.scannedThresholdCharsPerPage ?? DEFAULT_PDF_SCANNED_THRESHOLD_CHARS

  let loadingTask: PdfJsLoadingTaskLike | null = null
  let doc: PdfJsDocumentLike | null = null

  try {
    loadingTask = pdfjs.getDocument({
      data: bytes.slice(),
      cMapUrl,
      cMapPacked,
      password: options.password,
      isEvalSupported: false,
      useSystemFonts: false,
      verbosity: 0,
    })

    const onAbort = () => {
      void loadingTask?.destroy?.().catch(() => {})
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      doc = await loadingTask.promise
    } catch (error) {
      if (options.signal?.aborted) {
        throw new DocumentExtractError('ABORTED', 'PDF extraction was aborted.', { cause: error })
      }
      if (isPasswordError(error, pdfjs)) {
        return {
          kind: 'pdf',
          status: 'ENCRYPTED',
          filename,
          mime: 'application/pdf',
          pageCount: 0,
          pages: [],
          text: '',
          charCount: 0,
          nonWhitespaceCharCount: 0,
          warnings: ['该 PDF 文档已加密，无法在未提供密码的情况下提取正文。'],
        }
      }
      throw new DocumentExtractError(
        'CORRUPT_DOCUMENT',
        error instanceof Error ? error.message : 'Failed to parse PDF document.',
        { cause: error },
      )
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }

    const totalPages = doc.numPages
    const pageLimit = Math.min(totalPages, maxPages)
    const warnings: string[] = []
    if (totalPages > maxPages) {
      warnings.push(`PDF 共 ${totalPages} 页，已按安全上限仅提取前 ${maxPages} 页。`)
    }

    const pages: ExtractedPage[] = []
    let totalNonWhitespace = 0

    for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
      checkAborted(options.signal)
      const page = await doc.getPage(pageNum)
      try {
        const content = await page.getTextContent()
        const text = formatPdfTextItems(content.items)
        totalNonWhitespace += countNonWhitespace(text)
        pages.push({ page: pageNum, text })
      } finally {
        page.cleanup?.()
      }
    }

    const fullText = pages
      .map((p) => p.text)
      .filter((t) => t.length > 0)
      .join('\n\n')

    const avgNonWhitespace = pageLimit > 0 ? totalNonWhitespace / pageLimit : 0
    const status: DocumentExtractionStatus =
      pageLimit > 0 && avgNonWhitespace < scannedThreshold ? 'SCANNED_NEEDS_OCR' : 'READY'

    if (status === 'SCANNED_NEEDS_OCR') {
      warnings.push(
        `检测到该 PDF 共 ${pageLimit} 页，平均每页仅 ${Math.round(avgNonWhitespace * 10) / 10} 个有效字符（低于 ${scannedThreshold}），疑似扫描件或纯图片，需要 OCR 处理后再入库。`,
      )
    }

    return {
      kind: 'pdf',
      status,
      filename,
      mime: 'application/pdf',
      pageCount: pageLimit,
      pages,
      text: fullText,
      charCount: fullText.length,
      nonWhitespaceCharCount: totalNonWhitespace,
      warnings,
      metadata: {
        totalPdfPages: totalPages,
        cMapUrl,
        cMapPacked,
      },
    }
  } finally {
    await doc?.cleanup?.().catch(() => {})
    if (loadingTask?.destroy) {
      await loadingTask.destroy().catch(() => {})
    } else if (doc?.destroy) {
      await Promise.resolve(doc.destroy()).catch(() => {})
    }
  }
}

interface ValidatedZipArchive {
  entries: Record<string, Uint8Array>
  entryCount: number
  totalUncompressedBytes: number
}

function assertSafeZipEntryPath(name: string): void {
  if (!name || name.includes('\0') || name.startsWith('/') || name.startsWith('\\')) {
    throw new DocumentExtractError('PATH_TRAVERSAL', `Unsafe archive entry path "${name}".`)
  }
  if (/^[a-zA-Z]:/.test(name)) {
    throw new DocumentExtractError('PATH_TRAVERSAL', `Drive-qualified archive entry path "${name}".`)
  }
  const segments = name.split(/[/\\]/)
  for (const segment of segments) {
    if (segment === '..') {
      throw new DocumentExtractError('PATH_TRAVERSAL', `Path traversal detected in archive entry "${name}".`)
    }
  }
}

function inflateBoundedOfficeZip(
  bytes: Uint8Array,
  options: {
    maxEntries: number
    maxTotalUncompressedBytes: number
    maxCompressionRatio: number
    ratioCheckMinBytes: number
    shouldExtract?: (normalizedName: string) => boolean
  },
): ValidatedZipArchive {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new DocumentExtractError('CORRUPT_ARCHIVE', 'Input is not a valid ZIP/Office archive.')
  }

  let entryCount = 0
  let totalUncompressed = 0
  const compressedSizes = new Map<string, number>()

  let rawEntries: Record<string, Uint8Array>
  try {
    rawEntries = unzipSync(bytes, {
      filter(file: UnzipFileInfo): boolean {
        entryCount += 1
        if (entryCount > options.maxEntries) {
          throw new DocumentExtractError(
            'ZIP_BOMB',
            `Archive exceeds maximum entry count (${options.maxEntries}).`,
          )
        }

        assertSafeZipEntryPath(file.name)

        const uncompressed = Math.max(0, file.originalSize || 0)
        const compressed = Math.max(0, file.size || 0)
        if (uncompressed > options.maxTotalUncompressedBytes) {
          throw new DocumentExtractError(
            'ZIP_BOMB',
            `Archive entry "${file.name}" exceeds maximum uncompressed size (${options.maxTotalUncompressedBytes} bytes).`,
          )
        }

        totalUncompressed += uncompressed
        if (totalUncompressed > options.maxTotalUncompressedBytes) {
          throw new DocumentExtractError(
            'ZIP_BOMB',
            `Archive uncompressed total exceeds ${options.maxTotalUncompressedBytes} bytes.`,
          )
        }

        if (uncompressed > options.ratioCheckMinBytes) {
          const ratio = compressed === 0 ? Number.POSITIVE_INFINITY : uncompressed / compressed
          if (ratio > options.maxCompressionRatio) {
            throw new DocumentExtractError(
              'ZIP_BOMB',
              `Archive entry "${file.name}" compression ratio (${Math.round(ratio)}:1) exceeds safety limit (${options.maxCompressionRatio}:1).`,
            )
          }
        }

        const normalized = file.name.replace(/\\/g, '/')
        compressedSizes.set(normalized, compressed)
        return options.shouldExtract ? options.shouldExtract(normalized) : true
      },
    })
  } catch (error) {
    if (error instanceof DocumentExtractError) throw error
    throw new DocumentExtractError(
      'CORRUPT_ARCHIVE',
      error instanceof Error ? error.message : 'Failed to decompress Office archive.',
      { cause: error },
    )
  }

  let actualExtractedTotal = 0
  const entries: Record<string, Uint8Array> = {}
  for (const [name, data] of Object.entries(rawEntries)) {
    const normalized = name.replace(/\\/g, '/')
    actualExtractedTotal += data.byteLength
    if (actualExtractedTotal > options.maxTotalUncompressedBytes) {
      throw new DocumentExtractError(
        'ZIP_BOMB',
        `Decompressed archive bytes exceed ${options.maxTotalUncompressedBytes} bytes.`,
      )
    }
    const compressed = compressedSizes.get(normalized) ?? 0
    if (data.byteLength > options.ratioCheckMinBytes) {
      const ratio = compressed === 0 ? Number.POSITIVE_INFINITY : data.byteLength / compressed
      if (ratio > options.maxCompressionRatio) {
        throw new DocumentExtractError(
          'ZIP_BOMB',
          `Decompressed entry "${normalized}" ratio (${Math.round(ratio)}:1) exceeds limit (${options.maxCompressionRatio}:1).`,
        )
      }
    }
    entries[normalized] = data
  }

  return {
    entries,
    entryCount,
    totalUncompressedBytes: Math.max(totalUncompressed, actualExtractedTotal),
  }
}

function assertSafeXml(xml: string, maxDepth: number): void {
  let depth = 0
  let i = 0
  const len = xml.length

  while (i < len) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) break

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      if (end === -1) {
        throw new DocumentExtractError('XML_INVALID', 'Unterminated XML comment.')
      }
      i = end + 3
      continue
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end === -1) {
        throw new DocumentExtractError('XML_INVALID', 'Unterminated CDATA section.')
      }
      i = end + 3
      continue
    }

    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      if (end === -1) {
        throw new DocumentExtractError('XML_INVALID', 'Unterminated XML processing instruction.')
      }
      i = end + 2
      continue
    }

    if (xml.startsWith('<!', lt)) {
      const head = xml.slice(lt, lt + 12).toUpperCase()
      if (head.startsWith('<!DOCTYPE') || head.startsWith('<!ENTITY')) {
        throw new DocumentExtractError(
          'XML_INVALID',
          'DOCTYPE and ENTITY declarations are forbidden in Office XML.',
        )
      }
      const end = xml.indexOf('>', lt + 2)
      if (end === -1) throw new DocumentExtractError('XML_INVALID', 'Unterminated XML declaration.')
      i = end + 1
      continue
    }

    let j = lt + 1
    let quote: string | null = null
    while (j < len) {
      const ch = xml[j]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      j++
    }
    if (j >= len) {
      throw new DocumentExtractError('XML_INVALID', 'Unterminated XML tag.')
    }

    const isClosing = xml[lt + 1] === '/'
    const isSelfClosing = !isClosing && xml[j - 1] === '/'
    if (isClosing) {
      depth = Math.max(0, depth - 1)
    } else if (!isSelfClosing) {
      depth += 1
      if (depth > maxDepth) {
        throw new DocumentExtractError(
          'XML_DEPTH_EXCEEDED',
          `XML nesting depth exceeds maximum allowed limit (${maxDepth}).`,
        )
      }
    }

    i = j + 1
  }
}

function decodeXmlBasicEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, token: string) => {
    switch (token) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const codePoint = token.startsWith('#x') || token.startsWith('#X')
          ? Number.parseInt(token.slice(2), 16)
          : Number.parseInt(token.slice(1), 10)
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
        try {
          return String.fromCodePoint(codePoint)
        } catch {
          return match
        }
      }
    }
  })
}

type OrderedXmlNode = Record<string, unknown>

function parseOrderedXml(bytes: Uint8Array, maxDepth: number): OrderedXmlNode[] {
  const xml = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  assertSafeXml(xml, maxDepth)
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    removeNSPrefix: true,
    trimValues: false,
    parseTagValue: false,
    parseAttributeValue: false,
    processEntities: false,
    maxNestedTags: maxDepth,
    ignoreDeclaration: true,
    ignorePiTags: true,
  })
  try {
    const parsed = parser.parse(xml)
    return Array.isArray(parsed) ? (parsed as OrderedXmlNode[]) : []
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (/nested|depth/i.test(msg)) {
      throw new DocumentExtractError('XML_DEPTH_EXCEEDED', msg, { cause: error })
    }
    throw new DocumentExtractError('XML_INVALID', msg, { cause: error })
  }
}

function getNodeTag(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key
  }
  return null
}

function getNodeChildren(node: OrderedXmlNode, tag: string): OrderedXmlNode[] {
  const val = node[tag]
  return Array.isArray(val) ? (val as OrderedXmlNode[]) : []
}

function getNodeAttrs(node: OrderedXmlNode): Record<string, string> {
  const attrs = node[':@']
  return attrs && typeof attrs === 'object' ? (attrs as Record<string, string>) : {}
}

function getNodeText(node: OrderedXmlNode): string {
  const raw = node['#text']
  if (typeof raw === 'string') return decodeXmlBasicEntities(raw)
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return ''
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

function formatMarkdownTable(rows: string[][]): string {
  const nonEmpty = rows.filter((row) => row.some((cell) => cell.trim().length > 0))
  if (nonEmpty.length === 0) return ''
  const colCount = Math.max(...nonEmpty.map((r) => r.length), 1)
  const padRow = (row: string[]) =>
    Array.from({ length: colCount }, (_, idx) => escapeMarkdownCell(row[idx] ?? ''))
  const header = padRow(nonEmpty[0])
  const sep = Array.from({ length: colCount }, () => '---')
  const body = nonEmpty.slice(1).map(padRow)
  return [
    `| ${header.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...body.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

function detectDocxHeadingLevel(pPrChildren: OrderedXmlNode[]): number | null {
  for (const child of pPrChildren) {
    const tag = getNodeTag(child)
    const attrs = getNodeAttrs(child)
    if (tag === 'pStyle') {
      const val = (attrs['@_val'] ?? '').trim()
      const headingMatch = /^(?:Heading|标题|heading|H)\s*([1-6])$/i.exec(val)
      if (headingMatch) return Number(headingMatch[1])
      if (/^[1-6]$/.test(val)) return Number(val)
      if (/^Title$/i.test(val)) return 1
      if (/^Subtitle$/i.test(val)) return 2
    }
    if (tag === 'outlineLvl') {
      const lvl = Number.parseInt(attrs['@_val'] ?? '', 10)
      if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) return lvl + 1
    }
  }
  return null
}

function hasDocxListProperty(pPrChildren: OrderedXmlNode[]): boolean {
  return pPrChildren.some((child) => getNodeTag(child) === 'numPr')
}

function collectDocxParagraph(children: OrderedXmlNode[]): {
  markdown: string
  hasPageBreakBefore: boolean
  hasPageBreakAfter: boolean
} {
  let headingLevel: number | null = null
  let isList = false
  let hasPageBreakBefore = false
  let hasPageBreakAfter = false
  let text = ''

  const walk = (nodes: OrderedXmlNode[]) => {
    for (const node of nodes) {
      if ('#text' in node) {
        text += getNodeText(node)
        continue
      }
      const tag = getNodeTag(node)
      if (!tag) continue
      const inner = getNodeChildren(node, tag)
      const attrs = getNodeAttrs(node)

      if (tag === 'pPr') {
        headingLevel = detectDocxHeadingLevel(inner)
        isList = hasDocxListProperty(inner)
        if (inner.some((c) => getNodeTag(c) === 'pageBreakBefore')) {
          hasPageBreakBefore = true
        }
        continue
      }
      if (tag === 'rPr' || tag === 'del' || tag === 'instrText') {
        continue
      }
      if (tag === 't') {
        for (const piece of inner) {
          if ('#text' in piece) text += getNodeText(piece)
        }
        continue
      }
      if (tag === 'tab') {
        text += '\t'
        continue
      }
      if (tag === 'br' || tag === 'cr') {
        if (attrs['@_type'] === 'page') {
          if (text.trim().length === 0) hasPageBreakBefore = true
          else hasPageBreakAfter = true
        } else {
          text += '\n'
        }
        continue
      }
      walk(inner)
    }
  }

  walk(children)
  const cleaned = text.trim()
  if (!cleaned) {
    return { markdown: '', hasPageBreakBefore, hasPageBreakAfter }
  }
  if (headingLevel !== null) {
    return {
      markdown: `${'#'.repeat(headingLevel)} ${cleaned}`,
      hasPageBreakBefore,
      hasPageBreakAfter,
    }
  }
  if (isList) {
    return { markdown: `- ${cleaned}`, hasPageBreakBefore, hasPageBreakAfter }
  }
  return { markdown: cleaned, hasPageBreakBefore, hasPageBreakAfter }
}

function collectDocxTable(children: OrderedXmlNode[]): string {
  const rows: string[][] = []
  for (const node of children) {
    if (getNodeTag(node) !== 'tr') continue
    const trChildren = getNodeChildren(node, 'tr')
    const cells: string[] = []
    for (const cellNode of trChildren) {
      if (getNodeTag(cellNode) !== 'tc') continue
      const tcChildren = getNodeChildren(cellNode, 'tc')
      const cellParagraphs: string[] = []
      for (const tcChild of tcChildren) {
        if (getNodeTag(tcChild) === 'p') {
          const para = collectDocxParagraph(getNodeChildren(tcChild, 'p'))
          if (para.markdown) cellParagraphs.push(para.markdown.replace(/^#{1,6}\s+/, ''))
        }
      }
      cells.push(cellParagraphs.join(' '))
    }
    if (cells.length > 0) rows.push(cells)
  }
  return formatMarkdownTable(rows)
}

function extractDocxFromZip(entries: Record<string, Uint8Array>, maxXmlDepth: number): ExtractedPage[] {
  const docXml = entries['word/document.xml']
  if (!docXml) {
    throw new DocumentExtractError('CORRUPT_DOCUMENT', 'DOCX archive is missing word/document.xml.')
  }
  const tree = parseOrderedXml(docXml, maxXmlDepth)

  const findBody = (nodes: OrderedXmlNode[]): OrderedXmlNode[] | null => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      const children = getNodeChildren(node, tag)
      if (tag === 'body') return children
      const found = findBody(children)
      if (found) return found
    }
    return null
  }

  const bodyNodes = findBody(tree) ?? tree
  const pageBlocks: string[][] = [[]]

  const pushBlock = (block: string) => {
    if (!block.trim()) return
    pageBlocks[pageBlocks.length - 1].push(block)
  }

  const startNextPage = () => {
    if (pageBlocks[pageBlocks.length - 1].length > 0) {
      pageBlocks.push([])
    }
  }

  const walkBody = (nodes: OrderedXmlNode[]) => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      const children = getNodeChildren(node, tag)
      if (tag === 'p') {
        const para = collectDocxParagraph(children)
        if (para.hasPageBreakBefore) startNextPage()
        if (para.markdown) pushBlock(para.markdown)
        if (para.hasPageBreakAfter) startNextPage()
      } else if (tag === 'tbl') {
        const tableMd = collectDocxTable(children)
        if (tableMd) pushBlock(tableMd)
      } else if (tag === 'sdt' || tag === 'sdtContent') {
        walkBody(children)
      }
    }
  }

  walkBody(bodyNodes)

  const nonEmptyPages = pageBlocks.filter((blocks) => blocks.length > 0)
  if (nonEmptyPages.length === 0) {
    return [{ page: 1, text: '' }]
  }
  return nonEmptyPages.map((blocks, idx) => ({
    page: idx + 1,
    text: blocks.join('\n\n'),
  }))
}

function collectDrawingParagraphText(nodes: OrderedXmlNode[]): string {
  let out = ''
  const walk = (list: OrderedXmlNode[]) => {
    for (const node of list) {
      if ('#text' in node) {
        out += getNodeText(node)
        continue
      }
      const tag = getNodeTag(node)
      if (!tag) continue
      const inner = getNodeChildren(node, tag)
      if (tag === 't') {
        for (const piece of inner) {
          if ('#text' in piece) out += getNodeText(piece)
        }
        continue
      }
      if (tag === 'br') {
        out += '\n'
        continue
      }
      if (tag === 'rPr' || tag === 'pPr' || tag === 'endParaRPr') continue
      walk(inner)
    }
  }
  walk(nodes)
  return out.trim()
}

function collectPptxTable(tblChildren: OrderedXmlNode[]): string {
  const rows: string[][] = []
  for (const node of tblChildren) {
    if (getNodeTag(node) !== 'tr') continue
    const cells: string[] = []
    for (const cellNode of getNodeChildren(node, 'tr')) {
      if (getNodeTag(cellNode) !== 'tc') continue
      const paras: string[] = []
      const collectParas = (list: OrderedXmlNode[]) => {
        for (const n of list) {
          const t = getNodeTag(n)
          if (!t) continue
          const inner = getNodeChildren(n, t)
          if (t === 'p') {
            const text = collectDrawingParagraphText(inner)
            if (text) paras.push(text)
          } else {
            collectParas(inner)
          }
        }
      }
      collectParas(getNodeChildren(cellNode, 'tc'))
      cells.push(paras.join(' '))
    }
    if (cells.length > 0) rows.push(cells)
  }
  return formatMarkdownTable(rows)
}

function isPptxTitleShape(spChildren: OrderedXmlNode[]): boolean {
  const check = (nodes: OrderedXmlNode[]): boolean => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      if (tag === 'ph') {
        const type = (getNodeAttrs(node)['@_type'] ?? '').toLowerCase()
        if (type === 'title' || type === 'ctrtitle') return true
      }
      if (tag === 'nvSpPr' || tag === 'nvPr') {
        if (check(getNodeChildren(node, tag))) return true
      }
    }
    return false
  }
  return check(spChildren)
}

function extractPptxSlide(xmlBytes: Uint8Array, slideNum: number, maxXmlDepth: number): ExtractedPage {
  const tree = parseOrderedXml(xmlBytes, maxXmlDepth)
  let heading: string | undefined
  const blocks: string[] = []

  const walk = (nodes: OrderedXmlNode[]) => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      const children = getNodeChildren(node, tag)

      if (tag === 'sp') {
        const isTitle = isPptxTitleShape(children)
        const paras: string[] = []
        const findParas = (list: OrderedXmlNode[]) => {
          for (const item of list) {
            const t = getNodeTag(item)
            if (!t) continue
            const inner = getNodeChildren(item, t)
            if (t === 'p') {
              const text = collectDrawingParagraphText(inner)
              if (text) paras.push(text)
            } else if (t === 'txBody') {
              findParas(inner)
            }
          }
        }
        findParas(children)
        if (paras.length > 0) {
          if (isTitle && !heading) {
            heading = paras.join(' ')
            blocks.push(`# ${heading}`)
          } else {
            blocks.push(paras.join('\n'))
          }
        }
        continue
      }

      if (tag === 'tbl') {
        const md = collectPptxTable(children)
        if (md) blocks.push(md)
        continue
      }

      walk(children)
    }
  }

  walk(tree)

  return {
    page: slideNum,
    ...(heading ? { heading } : {}),
    text: blocks.join('\n\n'),
  }
}

function extractPptxFromZip(entries: Record<string, Uint8Array>, maxXmlDepth: number): ExtractedPage[] {
  const slideEntries: Array<{ num: number; path: string }> = []
  for (const path of Object.keys(entries)) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(path)
    if (match) {
      slideEntries.push({ num: Number.parseInt(match[1], 10), path })
    }
  }
  slideEntries.sort((a, b) => a.num - b.num)
  if (slideEntries.length === 0) {
    throw new DocumentExtractError('CORRUPT_DOCUMENT', 'PPTX archive contains no slide XML entries.')
  }

  return slideEntries.map((entry) => extractPptxSlide(entries[entry.path], entry.num, maxXmlDepth))
}

function columnLettersToIndex(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1]?.toUpperCase()
  if (!letters) return -1
  let index = 0
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64)
  }
  return index - 1
}

function collectSharedStrings(xmlBytes: Uint8Array | undefined, maxXmlDepth: number): string[] {
  if (!xmlBytes) return []
  const tree = parseOrderedXml(xmlBytes, maxXmlDepth)
  const strings: string[] = []

  const extractSiText = (nodes: OrderedXmlNode[]): string => {
    let text = ''
    for (const node of nodes) {
      if ('#text' in node) {
        text += getNodeText(node)
        continue
      }
      const tag = getNodeTag(node)
      if (!tag || tag === 'rPr' || tag === 'rPh' || tag === 'phoneticPr') continue
      text += extractSiText(getNodeChildren(node, tag))
    }
    return text
  }

  const walk = (nodes: OrderedXmlNode[]) => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      const inner = getNodeChildren(node, tag)
      if (tag === 'si') {
        strings.push(extractSiText(inner))
      } else {
        walk(inner)
      }
    }
  }
  walk(tree)
  return strings
}

function parseWorkbookSheetDefs(
  entries: Record<string, Uint8Array>,
  maxXmlDepth: number,
): Array<{ name: string; path: string }> {
  const relMap = new Map<string, string>()
  const relsBytes = entries['xl/_rels/workbook.xml.rels']
  if (relsBytes) {
    const relsTree = parseOrderedXml(relsBytes, maxXmlDepth)
    const walkRels = (nodes: OrderedXmlNode[]) => {
      for (const node of nodes) {
        const tag = getNodeTag(node)
        if (!tag) continue
        if (tag === 'Relationship') {
          const attrs = getNodeAttrs(node)
          const id = attrs['@_Id']
          const target = attrs['@_Target']
          if (id && target) {
            const clean = target.replace(/^\/+/, '')
            relMap.set(id, clean.startsWith('xl/') ? clean : `xl/${clean}`)
          }
        } else {
          walkRels(getNodeChildren(node, tag))
        }
      }
    }
    walkRels(relsTree)
  }

  const defs: Array<{ name: string; path: string }> = []
  const workbookBytes = entries['xl/workbook.xml']
  if (workbookBytes) {
    const wbTree = parseOrderedXml(workbookBytes, maxXmlDepth)
    let sheetCounter = 0
    const walkWb = (nodes: OrderedXmlNode[]) => {
      for (const node of nodes) {
        const tag = getNodeTag(node)
        if (!tag) continue
        if (tag === 'sheet') {
          sheetCounter += 1
          const attrs = getNodeAttrs(node)
          const name = decodeXmlBasicEntities(attrs['@_name'] ?? `Sheet${sheetCounter}`)
          const rId = attrs['@_id'] ?? attrs['@_r:id'] ?? ''
          const resolved = (rId && relMap.get(rId)) || `xl/worksheets/sheet${sheetCounter}.xml`
          if (entries[resolved]) {
            defs.push({ name, path: resolved })
          }
        } else {
          walkWb(getNodeChildren(node, tag))
        }
      }
    }
    walkWb(wbTree)
  }

  if (defs.length > 0) return defs

  const sheetPaths = Object.keys(entries)
    .map((path) => {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(path)
      return m ? { num: Number.parseInt(m[1], 10), path } : null
    })
    .filter((v): v is { num: number; path: string } => v !== null)
    .sort((a, b) => a.num - b.num)

  return sheetPaths.map((s) => ({ name: `Sheet${s.num}`, path: s.path }))
}

function parseWorksheetRowsXml(
  xmlBytes: Uint8Array,
  sharedStrings: readonly string[],
  maxXmlDepth: number,
): string[][] {
  const tree = parseOrderedXml(xmlBytes, maxXmlDepth)
  const rows: string[][] = []

  const extractInlineText = (nodes: OrderedXmlNode[]): string => {
    let text = ''
    for (const node of nodes) {
      if ('#text' in node) {
        text += getNodeText(node)
        continue
      }
      const tag = getNodeTag(node)
      if (!tag || tag === 'rPr') continue
      text += extractInlineText(getNodeChildren(node, tag))
    }
    return text
  }

  const extractCellValue = (cellAttrs: Record<string, string>, cellChildren: OrderedXmlNode[]): string => {
    const cellType = cellAttrs['@_t'] ?? ''
    if (cellType === 'inlineStr') {
      return extractInlineText(cellChildren)
    }
    let rawVal = ''
    for (const child of cellChildren) {
      const tag = getNodeTag(child)
      if (tag === 'v' || tag === 'is') {
        rawVal = extractInlineText(getNodeChildren(child, tag))
        break
      }
    }
    if (cellType === 's') {
      const idx = Number.parseInt(rawVal.trim(), 10)
      return Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : ''
    }
    if (cellType === 'b') {
      return rawVal.trim() === '1' ? 'TRUE' : 'FALSE'
    }
    return rawVal
  }

  const walk = (nodes: OrderedXmlNode[]) => {
    for (const node of nodes) {
      const tag = getNodeTag(node)
      if (!tag) continue
      const inner = getNodeChildren(node, tag)
      if (tag === 'row') {
        const rowValues: string[] = []
        let nextCol = 0
        for (const cellNode of inner) {
          if (getNodeTag(cellNode) !== 'c') continue
          const attrs = getNodeAttrs(cellNode)
          const colIdx = attrs['@_r'] ? columnLettersToIndex(attrs['@_r']) : nextCol
          const targetCol = colIdx >= 0 ? colIdx : nextCol
          while (rowValues.length < targetCol) rowValues.push('')
          rowValues[targetCol] = extractCellValue(attrs, getNodeChildren(cellNode, 'c'))
          nextCol = targetCol + 1
        }
        if (rowValues.some((v) => v.trim().length > 0)) {
          rows.push(rowValues)
        }
      } else {
        walk(inner)
      }
    }
  }

  walk(tree)
  return rows
}

function formatXlsxCellValue(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val)
  return JSON.stringify(val)
}

async function extractXlsxFromZip(
  rawZipBytes: Uint8Array,
  entries: Record<string, Uint8Array>,
  maxXmlDepth: number,
): Promise<ExtractedPage[]> {
  // Validate every XML entry inside the XLSX archive against XXE & nesting depth > maxXmlDepth
  // before letting either read-excel-file or fast-xml-parser read it.
  const decoder = new TextDecoder('utf-8', { fatal: false })
  for (const [path, content] of Object.entries(entries)) {
    if (path.endsWith('.xml') || path.endsWith('.rels')) {
      assertSafeXml(decoder.decode(content), maxXmlDepth)
    }
  }

  // Prefer MIT `read-excel-file` for full-featured XLSX workbooks (dates, formulas, shared strings),
  // falling back to our direct XML parser for minimal synthetic workbooks without rels/styles.
  try {
    const mod = await import('read-excel-file/universal-single-thread')
    const readXlsx = mod.default
    const sheets = await readXlsx(rawZipBytes)
    if (Array.isArray(sheets) && sheets.length > 0) {
      return sheets.map((sheet, idx) => {
        const sheetName = sheet.sheet || `Sheet${idx + 1}`
        const rows = sheet.data.map((row) => row.map(formatXlsxCellValue))
        const tableMd = formatMarkdownTable(rows)
        const text = tableMd ? `# ${sheetName}\n\n${tableMd}` : `# ${sheetName}`
        return { page: idx + 1, heading: sheetName, text }
      })
    }
  } catch {
    // Fall through to direct XML parsing.
  }

  const sharedStrings = collectSharedStrings(entries['xl/sharedStrings.xml'], maxXmlDepth)
  const sheetDefs = parseWorkbookSheetDefs(entries, maxXmlDepth)
  if (sheetDefs.length === 0) {
    throw new DocumentExtractError('CORRUPT_DOCUMENT', 'XLSX archive contains no worksheet XML entries.')
  }

  return sheetDefs.map((def, idx) => {
    const rows = parseWorksheetRowsXml(entries[def.path], sharedStrings, maxXmlDepth)
    const tableMd = formatMarkdownTable(rows)
    const text = tableMd ? `# ${def.name}\n\n${tableMd}` : `# ${def.name}`
    return {
      page: idx + 1,
      heading: def.name,
      text,
    }
  })
}

export async function extractOfficeDocument(
  input: BinaryDocumentInput,
  options: ExtractOfficeOptions = {},
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const filename = options.filename ?? (options.kind ? `document.${options.kind}` : 'document.docx')
  const detectedKind = options.kind ?? detectDocumentKind(filename, options.mime)
  if (detectedKind !== 'docx' && detectedKind !== 'pptx' && detectedKind !== 'xlsx') {
    throw new DocumentExtractError(
      'UNSUPPORTED_FORMAT',
      `Unsupported Office document format for "${filename}". Expected .docx, .pptx, or .xlsx.`,
    )
  }

  const bytes = await toUint8Array(input, options.signal)
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_MAX_ZIP_COMPRESSION_RATIO
  const ratioCheckMinBytes = options.ratioCheckMinBytes ?? DEFAULT_ZIP_RATIO_MIN_BYTES
  const maxXmlDepth = options.maxXmlDepth ?? DEFAULT_MAX_XML_DEPTH

  const shouldExtract = (path: string): boolean => {
    if (detectedKind === 'docx') {
      return path === 'word/document.xml'
    }
    if (detectedKind === 'pptx') {
      return /^ppt\/slides\/slide\d+\.xml$/i.test(path)
    }
    return path.endsWith('.xml') || path.endsWith('.rels')
  }

  const archive = inflateBoundedOfficeZip(bytes, {
    maxEntries,
    maxTotalUncompressedBytes,
    maxCompressionRatio,
    ratioCheckMinBytes,
    shouldExtract,
  })
  checkAborted(options.signal)

  let pages: ExtractedPage[]
  if (detectedKind === 'docx') {
    pages = extractDocxFromZip(archive.entries, maxXmlDepth)
  } else if (detectedKind === 'pptx') {
    pages = extractPptxFromZip(archive.entries, maxXmlDepth)
  } else {
    pages = await extractXlsxFromZip(bytes, archive.entries, maxXmlDepth)
  }

  const fullText = pages
    .map((p) => p.text)
    .filter((t) => t.length > 0)
    .join('\n\n')
  const nonWhitespace = countNonWhitespace(fullText)

  return {
    kind: detectedKind,
    status: 'READY',
    filename,
    mime: options.mime || KIND_DEFAULT_MIME[detectedKind],
    pageCount: pages.length,
    pages,
    text: fullText,
    charCount: fullText.length,
    nonWhitespaceCharCount: nonWhitespace,
    warnings: [],
    metadata: {
      archiveEntryCount: archive.entryCount,
      archiveUncompressedBytes: archive.totalUncompressedBytes,
    },
  }
}

export async function extractTextDocument(
  input: BinaryDocumentInput,
  options: ExtractTextOptions = {},
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const filename = options.filename ?? 'document.txt'
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TEXT_BYTES
  const detected = options.kind ?? detectDocumentKind(filename, options.mime)
  const kind: 'text' | 'markdown' | 'csv' | 'json' =
    detected === 'markdown' || detected === 'csv' || detected === 'json' ? detected : 'text'

  if (typeof Blob !== 'undefined' && input instanceof Blob && input.size > maxBytes) {
    throw new DocumentExtractError(
      'TOO_LARGE',
      `Text document "${filename}" (${input.size} bytes) exceeds ${maxBytes} byte limit.`,
    )
  }

  const bytes = await toUint8Array(input, options.signal)
  if (bytes.byteLength > maxBytes) {
    throw new DocumentExtractError(
      'TOO_LARGE',
      `Text document "${filename}" (${bytes.byteLength} bytes) exceeds ${maxBytes} byte limit.`,
    )
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new DocumentExtractError('INVALID_UTF8', `Document "${filename}" is not valid UTF-8.`, {
      cause: error,
    })
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

  const pages: ExtractedPage[] = normalized.includes('\u000C')
    ? normalized.split('\u000C').map((pageText, idx) => ({
        page: idx + 1,
        text: pageText.trim(),
      }))
    : [{ page: 1, text: normalized }]

  const nonWhitespace = countNonWhitespace(normalized)
  return {
    kind,
    status: 'READY',
    filename,
    mime: options.mime || KIND_DEFAULT_MIME[kind],
    pageCount: pages.length,
    pages,
    text: normalized,
    charCount: normalized.length,
    nonWhitespaceCharCount: nonWhitespace,
    warnings: [],
  }
}

function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

async function extractAudioDocument(
  blob: Blob,
  filename: string,
  mime: string,
  options: ExtractDocumentOptions,
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  if (!options.transcribeAudio) {
    throw new DocumentExtractError(
      'AUDIO_TRANSCRIBER_REQUIRED',
      `Audio file "${filename}" requires a local transcribeAudio hook.`,
    )
  }
  const transcript = await options.transcribeAudio(blob, filename)
  checkAborted(options.signal)

  const segments: AudioTranscriptSegment[] | undefined = transcript.segments?.length
    ? transcript.segments.map((seg) => ({
        ...(seg.start !== undefined ? { start: seg.start } : {}),
        ...(seg.end !== undefined ? { end: seg.end } : {}),
        text: seg.text,
      }))
    : undefined

  const formattedText =
    segments && segments.some((s) => s.start !== undefined && s.end !== undefined)
      ? segments
          .map((seg) =>
            seg.start !== undefined && seg.end !== undefined
              ? `[${formatTimestamp(seg.start)}–${formatTimestamp(seg.end)}] ${seg.text}`
              : seg.text,
          )
          .join('\n')
      : transcript.text.trim()

  const nonWhitespace = countNonWhitespace(formattedText)
  return {
    kind: 'audio',
    status: 'READY',
    filename,
    mime: mime || KIND_DEFAULT_MIME.audio,
    pageCount: 1,
    pages: [{ page: 1, text: formattedText }],
    text: formattedText,
    charCount: formattedText.length,
    nonWhitespaceCharCount: nonWhitespace,
    warnings: [],
    ...(segments ? { segments } : {}),
    ...(transcript.lang ? { metadata: { lang: transcript.lang } } : {}),
  }
}

function normalizeLocalInput(
  input: LocalDocumentInput,
  options: ExtractDocumentOptions,
): { filename: string; mime: string; blob?: Blob; bytes?: Uint8Array } {
  if ('blob' in input) {
    return {
      filename: options.filename ?? input.filename,
      mime: options.mime ?? input.mime ?? input.blob.type,
      blob: input.blob,
    }
  }
  if ('filename' in input) {
    const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes)
    return {
      filename: options.filename ?? input.filename,
      mime: options.mime ?? input.mime ?? '',
      bytes,
    }
  }
  return {
    filename: options.filename ?? input.name,
    mime: options.mime ?? input.type,
    blob: input,
  }
}

export async function extractDocumentDirectly(
  bytes: Uint8Array,
  filename: string,
  mime: string,
  options: ExtractDocumentOptions = {},
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const kind = detectDocumentKind(filename, mime)
  if (!kind) {
    throw new DocumentExtractError(
      'UNSUPPORTED_FORMAT',
      `Unsupported document format for "${filename}" (${mime || 'unknown MIME'}).`,
    )
  }

  if (kind === 'pdf') {
    return extractPdfDocument(bytes, {
      filename,
      cMapUrl: options.cMapUrl,
      cMapPacked: options.cMapPacked,
      workerSrc: options.workerSrc,
      password: options.password,
      maxPages: options.maxPages,
      scannedThresholdCharsPerPage: options.scannedThresholdCharsPerPage,
      signal: options.signal,
      loadPdfJs: options.loadPdfJs,
    })
  }

  if (kind === 'docx' || kind === 'pptx' || kind === 'xlsx') {
    return extractOfficeDocument(bytes, {
      filename,
      kind,
      mime,
      maxEntries: options.maxEntries,
      maxTotalUncompressedBytes: options.maxTotalUncompressedBytes,
      maxCompressionRatio: options.maxCompressionRatio,
      ratioCheckMinBytes: options.ratioCheckMinBytes,
      maxXmlDepth: options.maxXmlDepth,
      signal: options.signal,
    })
  }

  if (kind === 'audio') {
    const blob = new Blob([bytes.slice()], { type: mime || KIND_DEFAULT_MIME.audio })
    return extractAudioDocument(blob, filename, mime, options)
  }

  return extractTextDocument(bytes, {
    filename,
    kind,
    mime,
    maxBytes: options.maxBytes,
    signal: options.signal,
  })
}

async function runExtractionInWorker(
  bytes: Uint8Array,
  filename: string,
  mime: string,
  options: ExtractDocumentOptions,
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const worker = options.workerFactory
    ? options.workerFactory()
    : new Worker(new URL('./doc-extract.worker.ts', import.meta.url), { type: 'module' })

  const requestId = `extract-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const bufferCopy = bytes.slice().buffer

  return new Promise<DocumentExtractionResult>((resolve, reject) => {
    let settled = false

    const cleanup = () => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      worker.terminate()
    }

    const onAbort = () => {
      cleanup()
      reject(
        new DocumentExtractError('ABORTED', 'Document extraction worker was aborted.', {
          cause: options.signal?.reason,
        }),
      )
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    worker.onerror = (event) => {
      cleanup()
      reject(new Error(event.message || 'Document extraction worker crashed.'))
    }
    worker.onmessageerror = () => {
      cleanup()
      reject(new Error('Document extraction worker message transfer failed.'))
    }
    worker.onmessage = (event: MessageEvent<DocExtractWorkerResponse>) => {
      const data = event.data
      if (!data || data.id !== requestId) return
      cleanup()
      if (data.type === 'result') {
        resolve(data.result)
      } else {
        reject(new DocumentExtractError(data.code, data.message))
      }
    }

    const request: DocExtractWorkerRequest = {
      id: requestId,
      type: 'extract',
      filename,
      mime,
      bytes: bufferCopy,
      options: {
        cMapUrl: options.cMapUrl,
        cMapPacked: options.cMapPacked,
        workerSrc: options.workerSrc,
        password: options.password,
        maxBytes: options.maxBytes,
        maxPages: options.maxPages,
        scannedThresholdCharsPerPage: options.scannedThresholdCharsPerPage,
        maxEntries: options.maxEntries,
        maxTotalUncompressedBytes: options.maxTotalUncompressedBytes,
        maxCompressionRatio: options.maxCompressionRatio,
        ratioCheckMinBytes: options.ratioCheckMinBytes,
        maxXmlDepth: options.maxXmlDepth,
      },
    }

    worker.postMessage(request, [bufferCopy])
  })
}

export async function extractDocumentLocally(
  input: LocalDocumentInput,
  options: ExtractDocumentOptions = {},
): Promise<DocumentExtractionResult> {
  checkAborted(options.signal)
  const normalized = normalizeLocalInput(input, options)
  const kind = detectDocumentKind(normalized.filename, normalized.mime)
  if (!kind) {
    throw new DocumentExtractError(
      'UNSUPPORTED_FORMAT',
      `Unsupported document format for "${normalized.filename}".`,
    )
  }

  if (kind === 'audio') {
    const blob =
      normalized.blob ??
      new Blob([normalized.bytes!.slice()], {
        type: normalized.mime || KIND_DEFAULT_MIME.audio,
      })
    return extractAudioDocument(blob, normalized.filename, normalized.mime, options)
  }

  const bytes = normalized.bytes ?? (await toUint8Array(normalized.blob!, options.signal))

  const canUseWorker =
    options.useWorker !== false &&
    !options.loadPdfJs &&
    (typeof options.workerFactory === 'function' || typeof Worker !== 'undefined')

  if (canUseWorker) {
    try {
      return await runExtractionInWorker(bytes, normalized.filename, normalized.mime, options)
    } catch (error) {
      if (error instanceof DocumentExtractError) throw error
      if (options.signal?.aborted) {
        throw new DocumentExtractError('ABORTED', 'Document extraction was aborted.', {
          cause: error,
        })
      }
      // Graceful main-thread fallback if Worker bootstrap is unavailable in the runtime.
    }
  }

  return extractDocumentDirectly(bytes, normalized.filename, normalized.mime, options)
}

export interface UploadProgressInfo {
  phase: 'hashing' | 'uploading' | 'completing' | 'done'
  sessionId?: string
  bytesHashed: number
  bytesUploaded: number
  totalBytes: number
  chunkIndex?: number
  totalChunks: number
  skippedChunks: number
  fraction: number
}

export interface ResumableUploadOptions {
  filename?: string
  mime?: string
  baseUrl?: string
  sessionId?: string
  chunkSizeBytes?: number
  sha256?: string
  headers?: Record<string, string>
  credentials?: RequestCredentials
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  onSessionCreated?: (sessionId: string) => void
  onProgress?: (info: UploadProgressInfo) => void
}

export interface ResumableUploadResult {
  sessionId: string
  fileId?: string
  versionId?: string
  sha256: string
  sizeBytes: number
  chunkSizeBytes: number
  totalChunks: number
  uploadedChunks: number[]
  skippedChunks: number[]
  response: Record<string, unknown>
}

async function readSourceSlice(
  source: Blob | Uint8Array,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  checkAborted(signal)
  if (source instanceof Uint8Array) {
    return source.subarray(start, end)
  }
  const buf = await source.slice(start, end).arrayBuffer()
  checkAborted(signal)
  return new Uint8Array(buf)
}

async function hashSourceStreaming64KiB(
  source: Blob | Uint8Array,
  totalBytes: number,
  totalChunks: number,
  options: ResumableUploadOptions,
): Promise<string> {
  const hasher = new IncrementalSha256()
  let offset = 0
  while (offset < totalBytes) {
    checkAborted(options.signal)
    const end = Math.min(offset + SHA256_CHUNK_BYTES, totalBytes)
    const slice = await readSourceSlice(source, offset, end, options.signal)
    hasher.update(slice)
    offset = end
    options.onProgress?.({
      phase: 'hashing',
      sessionId: options.sessionId,
      bytesHashed: offset,
      bytesUploaded: 0,
      totalBytes,
      totalChunks,
      skippedChunks: 0,
      fraction: totalBytes > 0 ? (offset / totalBytes) * 0.15 : 0.15,
    })
  }
  return hasher.digestHex()
}

function parseChunkIndexList(payload: Record<string, unknown>): Set<number> {
  const raw =
    payload.uploadedChunks ?? payload.receivedChunks ?? payload.completedChunks ?? payload.chunks
  const set = new Set<number>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
        set.add(item)
      }
    }
  }
  return set
}

async function parseJsonResponse(resp: Response, label: string): Promise<Record<string, unknown>> {
  const text = await resp.text()
  if (!resp.ok) {
    throw new DocumentExtractError(
      'UPLOAD_FAILED',
      `${label} failed with HTTP ${resp.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
    )
  }
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { value: parsed }
  } catch {
    return {}
  }
}

export async function uploadFileResumable(
  source: File | Blob | Uint8Array,
  options: ResumableUploadOptions = {},
): Promise<ResumableUploadResult> {
  checkAborted(options.signal)
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new DocumentExtractError('UPLOAD_FAILED', 'No fetch implementation available for upload.')
  }

  const totalBytes = source instanceof Uint8Array ? source.byteLength : source.size
  const filename =
    options.filename ??
    (typeof File !== 'undefined' && source instanceof File ? source.name : 'upload.bin')
  const mime =
    options.mime ??
    (typeof Blob !== 'undefined' && source instanceof Blob && source.type
      ? source.type
      : 'application/octet-stream')
  let chunkSizeBytes = Math.max(1024, Math.floor(options.chunkSizeBytes ?? DEFAULT_UPLOAD_CHUNK_BYTES))
  let totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSizeBytes)
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
  const credentials = options.credentials ?? 'include'
  const baseHeaders = options.headers ?? {}

  const sha256 =
    options.sha256 ?? (await hashSourceStreaming64KiB(source, totalBytes, totalChunks, options))
  checkAborted(options.signal)

  let sessionId = options.sessionId
  const alreadyUploaded = new Set<number>()

  if (!sessionId) {
    const initResp = await fetchFn(`${baseUrl}/api/files/uploads/init`, {
      method: 'POST',
      credentials,
      signal: options.signal,
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders,
      },
      body: JSON.stringify({
        filename,
        mime,
        sizeBytes: totalBytes,
        sha256,
        chunkSizeBytes,
        totalChunks,
      }),
    })
    const initJson = await parseJsonResponse(initResp, 'Upload init')
    if (typeof initJson.sessionId !== 'string' || !initJson.sessionId) {
      throw new DocumentExtractError('UPLOAD_FAILED', 'Upload init response is missing sessionId.')
    }
    sessionId = initJson.sessionId
    if (typeof initJson.chunkSizeBytes === 'number' && initJson.chunkSizeBytes >= 1024) {
      chunkSizeBytes = Math.floor(initJson.chunkSizeBytes)
      totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSizeBytes)
    }
    for (const idx of parseChunkIndexList(initJson)) alreadyUploaded.add(idx)
    options.onSessionCreated?.(sessionId)
  }

  // Always inspect server upload session state to resume cleanly and skip already-stored chunks.
  const statusResp = await fetchFn(
    `${baseUrl}/api/files/uploads/${encodeURIComponent(sessionId)}`,
    {
      method: 'GET',
      credentials,
      signal: options.signal,
      headers: { ...baseHeaders },
    },
  )
  const statusJson = await parseJsonResponse(statusResp, 'Upload status')
  if (typeof statusJson.chunkSizeBytes === 'number' && statusJson.chunkSizeBytes >= 1024) {
    chunkSizeBytes = Math.floor(statusJson.chunkSizeBytes)
    totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSizeBytes)
  }
  for (const idx of parseChunkIndexList(statusJson)) alreadyUploaded.add(idx)

  const uploadedChunks: number[] = []
  const skippedChunks: number[] = []
  let bytesUploaded = 0

  for (let index = 0; index < totalChunks; index++) {
    checkAborted(options.signal)
    const start = index * chunkSizeBytes
    const end = Math.min(start + chunkSizeBytes, totalBytes)
    const sliceLen = end - start

    if (alreadyUploaded.has(index)) {
      skippedChunks.push(index)
      bytesUploaded += sliceLen
      options.onProgress?.({
        phase: 'uploading',
        sessionId,
        bytesHashed: totalBytes,
        bytesUploaded,
        totalBytes,
        chunkIndex: index,
        totalChunks,
        skippedChunks: skippedChunks.length,
        fraction: 0.15 + (totalBytes > 0 ? (bytesUploaded / totalBytes) * 0.8 : 0.8),
      })
      continue
    }

    const chunkBytes = await readSourceSlice(source, start, end, options.signal)
    const chunkSha256 = new IncrementalSha256().update(chunkBytes).digestHex()
    const chunkBody = new Uint8Array(chunkBytes)

    const putResp = await fetchFn(
      `${baseUrl}/api/files/uploads/${encodeURIComponent(sessionId)}/chunks/${index}`,
      {
        method: 'PUT',
        credentials,
        signal: options.signal,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Chunk-Index': String(index),
          'X-Chunk-Sha256': chunkSha256,
          ...baseHeaders,
        },
        body: chunkBody,
      },
    )
    if (!putResp.ok) {
      const errBody = await putResp.text().catch(() => '')
      throw new DocumentExtractError(
        'UPLOAD_FAILED',
        `Upload chunk ${index} failed with HTTP ${putResp.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
      )
    }

    uploadedChunks.push(index)
    bytesUploaded += sliceLen
    options.onProgress?.({
      phase: 'uploading',
      sessionId,
      bytesHashed: totalBytes,
      bytesUploaded,
      totalBytes,
      chunkIndex: index,
      totalChunks,
      skippedChunks: skippedChunks.length,
      fraction: 0.15 + (totalBytes > 0 ? (bytesUploaded / totalBytes) * 0.8 : 0.8),
    })
  }

  checkAborted(options.signal)
  options.onProgress?.({
    phase: 'completing',
    sessionId,
    bytesHashed: totalBytes,
    bytesUploaded: totalBytes,
    totalBytes,
    totalChunks,
    skippedChunks: skippedChunks.length,
    fraction: 0.96,
  })

  const completeResp = await fetchFn(
    `${baseUrl}/api/files/uploads/${encodeURIComponent(sessionId)}/complete`,
    {
      method: 'POST',
      credentials,
      signal: options.signal,
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders,
      },
      body: JSON.stringify({
        sha256,
        sizeBytes: totalBytes,
        totalChunks,
      }),
    },
  )
  const completeJson = await parseJsonResponse(completeResp, 'Upload complete')

  options.onProgress?.({
    phase: 'done',
    sessionId,
    bytesHashed: totalBytes,
    bytesUploaded: totalBytes,
    totalBytes,
    totalChunks,
    skippedChunks: skippedChunks.length,
    fraction: 1,
  })

  return {
    sessionId,
    fileId: typeof completeJson.fileId === 'string' ? completeJson.fileId : undefined,
    versionId: typeof completeJson.versionId === 'string' ? completeJson.versionId : undefined,
    sha256,
    sizeBytes: totalBytes,
    chunkSizeBytes,
    totalChunks,
    uploadedChunks,
    skippedChunks,
    response: completeJson,
  }
}
