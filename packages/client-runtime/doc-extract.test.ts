import { createHash } from 'node:crypto'
import { buildPdf } from '@openartifactsai/wasm-export'
import { zipSync } from 'fflate'
import { describe, expect, test, vi } from 'vitest'
import {
  extractDocumentLocally,
  extractOfficeDocument,
  extractPdfDocument,
  extractTextDocument,
  uploadFileResumable,
  type DocExtractWorkerRequest,
  type DocExtractWorkerResponse,
  type PdfJsModuleLike,
  type UploadProgressInfo,
} from './doc-extract'

const enc = new TextEncoder()

// Minimal valid 1x1 JPEG for constructing real PDFs via @openartifactsai/wasm-export.
const MINIMAL_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c,
  0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12, 0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
  0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01,
  0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01,
  0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
])

const LOCAL_CMAP_URL = new URL('../../node_modules/pdfjs-dist/cmaps/', import.meta.url).href

function buildSyntheticDocx(): Uint8Array {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>会员退卡与冻结制度</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>购卡 7 日内未开课支持全额退款，包含 &amp; VIP 专属权益。</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>年卡会员每年享有 1 次免费冻结机会</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>卡种</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>有效期</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>黑金私教年卡</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>365 天</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>第二页：转让审批流程</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>所有会籍转让需由店长在系统确认留痕。</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  return zipSync({
    '[Content_Types].xml': enc.encode('<Types/>'),
    'word/document.xml': enc.encode(docXml),
  })
}

function buildSyntheticMinimalXlsx(): Uint8Array {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="会员课时统计" sheetId="1" r:id="rId1"/>
    <sheet name="门店营收汇总" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6">
  <si><t>会员姓名</t></si>
  <si><t>剩余课时</t></si>
  <si><t>林悦</t></si>
  <si><t>门店</t></si>
  <si><t>月营收</t></si>
  <si><t>静安旗舰店</t></si>
</sst>`

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>24</v></c>
    </row>
  </sheetData>
</worksheet>`

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>3</v></c>
      <c r="B1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>5</v></c>
      <c r="B2"><v>186500</v></c>
    </row>
  </sheetData>
</worksheet>`

  return zipSync({
    'xl/workbook.xml': enc.encode(workbookXml),
    'xl/_rels/workbook.xml.rels': enc.encode(relsXml),
    'xl/sharedStrings.xml': enc.encode(sharedStringsXml),
    'xl/worksheets/sheet1.xml': enc.encode(sheet1Xml),
    'xl/worksheets/sheet2.xml': enc.encode(sheet2Xml),
  })
}

function buildSyntheticPptx(): Uint8Array {
  const makeSlide = (title: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:nvPr/></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`

  // Deliberately include slide10 alongside slide1 and slide2 to test numeric ordering!
  return zipSync({
    'ppt/slides/slide10.xml': enc.encode(makeSlide('第十页总结', '年度续费率目标 88%')),
    'ppt/slides/slide1.xml': enc.encode(makeSlide('Vivian 会所 Q1 复盘', '普拉提私教满意度 99.2%')),
    'ppt/slides/slide2.xml': enc.encode(makeSlide('第二页排班策略', '周末高峰增派两名资深教练')),
  })
}

describe('Client Office Extraction (DOCX / XLSX / PPTX) + Zip-Bomb & XML Security', () => {
  test('extracts synthetic DOCX with Chinese headings, lists, tables, XML entities, and page breaks', async () => {
    const docx = buildSyntheticDocx()
    const res = await extractOfficeDocument(docx, { filename: 'policy.docx' })

    expect(res.kind).toBe('docx')
    expect(res.status).toBe('READY')
    expect(res.pageCount).toBe(2)
    expect(res.pages[0].page).toBe(1)
    expect(res.pages[0].text).toContain('# 会员退卡与冻结制度')
    expect(res.pages[0].text).toContain('包含 & VIP 专属权益')
    expect(res.pages[0].text).toContain('- 年卡会员每年享有 1 次免费冻结机会')
    expect(res.pages[0].text).toContain('| 卡种 | 有效期 |')
    expect(res.pages[0].text).toContain('| 黑金私教年卡 | 365 天 |')
    expect(res.pages[1].page).toBe(2)
    expect(res.pages[1].text).toContain('## 第二页：转让审批流程')
    expect(res.pages[1].text).toContain('所有会籍转让需由店长在系统确认留痕')
  })

  test('extracts synthetic XLSX (both minimal XML and ExcelJS-generated) into per-sheet Markdown tables', async () => {
    const minimalXlsx = buildSyntheticMinimalXlsx()
    const minimalRes = await extractOfficeDocument(minimalXlsx, { filename: 'metrics.xlsx' })

    expect(minimalRes.kind).toBe('xlsx')
    expect(minimalRes.status).toBe('READY')
    expect(minimalRes.pageCount).toBe(2)
    expect(minimalRes.pages[0]).toMatchObject({ page: 1, heading: '会员课时统计' })
    expect(minimalRes.pages[0].text).toContain('| 会员姓名 | 剩余课时 |')
    expect(minimalRes.pages[0].text).toContain('| 林悦 | 24 |')
    expect(minimalRes.pages[1]).toMatchObject({ page: 2, heading: '门店营收汇总' })
    expect(minimalRes.pages[1].text).toContain('| 静安旗舰店 | 186500 |')

    // Round-trip a real ExcelJS workbook through read-excel-file + security validator!
    const excelMod = await import('exceljs')
    const ExcelJS = (excelMod as unknown as { default?: typeof import('exceljs') }).default ?? excelMod
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('私教课表')
    ws.addRow(['教练', '课程', '人数'])
    ws.addRow(['张教练', '普拉提核心', 6])
    const buf = new Uint8Array(await wb.xlsx.writeBuffer())

    const fullRes = await extractDocumentLocally({ bytes: buf, filename: 'schedule.xlsx' })
    expect(fullRes.kind).toBe('xlsx')
    expect(fullRes.status).toBe('READY')
    expect(fullRes.pages).toHaveLength(1)
    expect(fullRes.pages[0].heading).toBe('私教课表')
    expect(fullRes.pages[0].text).toContain('| 张教练 | 普拉提核心 | 6 |')
  })

  test('extracts synthetic multi-slide PPTX in strict numeric slide order', async () => {
    const pptx = buildSyntheticPptx()
    const res = await extractOfficeDocument(pptx, { filename: 'q1-deck.pptx' })

    expect(res.kind).toBe('pptx')
    expect(res.status).toBe('READY')
    expect(res.pageCount).toBe(3)
    expect(res.pages.map((p) => p.page)).toEqual([1, 2, 10])
    expect(res.pages[0].heading).toBe('Vivian 会所 Q1 复盘')
    expect(res.pages[0].text).toContain('普拉提私教满意度 99.2%')
    expect(res.pages[1].heading).toBe('第二页排班策略')
    expect(res.pages[2].heading).toBe('第十页总结')
    expect(res.pages[2].text).toContain('年度续费率目标 88%')
  })

  test('rejects zip-bomb excessive compression ratio (> 100:1 for > 64 KiB entries)', async () => {
    // 256 KiB of zeros compresses to ~300 bytes (~850:1 ratio) at deflate level 9.
    const zeros = new Uint8Array(256 * 1024)
    const bombZip = zipSync({ 'word/document.xml': [zeros, { level: 9 }] })

    await expect(extractOfficeDocument(bombZip, { filename: 'bomb.docx' })).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'ZIP_BOMB',
    })
  })

  test('rejects zip archive exceeding max entry count (> 2000)', async () => {
    const files: Record<string, Uint8Array> = {}
    for (let i = 0; i < 2005; i++) {
      files[`entries/f${i}.txt`] = enc.encode('x')
    }
    const hugeDirZip = zipSync(files)

    await expect(extractOfficeDocument(hugeDirZip, { filename: 'many.docx' })).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'ZIP_BOMB',
    })
  })

  test('rejects zip path traversal entries (../)', async () => {
    const evilZip = zipSync({
      '../outside.txt': enc.encode('escaped'),
      'word/document.xml': enc.encode('<w:document><w:body/></w:document>'),
    })

    await expect(extractOfficeDocument(evilZip, { filename: 'traversal.docx' })).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'PATH_TRAVERSAL',
    })
  })

  test('rejects XML nesting depth > 40 and DOCTYPE/ENTITY declarations', async () => {
    const deepOpen = Array.from({ length: 45 }, (_, i) => `<n${i}>`).join('')
    const deepClose = Array.from({ length: 45 }, (_, i) => `</n${44 - i}>`).join('')
    const deepDocx = zipSync({
      'word/document.xml': enc.encode(`<?xml version="1.0"?>${deepOpen}boom${deepClose}`),
    })

    await expect(extractOfficeDocument(deepDocx, { filename: 'deep.docx' })).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'XML_DEPTH_EXCEEDED',
    })

    const xxeDocx = zipSync({
      'word/document.xml': enc.encode(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY lol "lololol">]><w:document><w:body><w:p><w:r><w:t>&lol;</w:t></w:r></w:p></w:body></w:document>',
      ),
    })

    await expect(extractOfficeDocument(xxeDocx, { filename: 'xxe.docx' })).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'XML_INVALID',
    })
  })
})

describe('Client PDF Extraction (Real Chinese CJK PDF, Scanned Detection & Encrypted Detection)', () => {
  test('round-trips a real multi-page Chinese PDF from @openartifactsai/wasm-export with 1-indexed pages', async () => {
    const pdfBytes = await buildPdf(
      [
        {
          jpeg: MINIMAL_JPEG,
          pixelWidth: 1,
          pixelHeight: 1,
          width: 595,
          height: 842,
          text: [
            { text: '第一页：会员退卡与转让规则说明', x: 36, baseline: 60, size: 14, width: 280 },
            { text: '购卡七日内未开课可申请全额退款。', x: 36, baseline: 84, size: 12, width: 260 },
          ],
        },
        {
          jpeg: MINIMAL_JPEG,
          pixelWidth: 1,
          pixelHeight: 1,
          width: 595,
          height: 842,
          text: [
            { text: '第二页：普拉提私教课预约与改签规范', x: 36, baseline: 60, size: 14, width: 300 },
            { text: '提前六小时免费改签，逾期按半课时计费。', x: 36, baseline: 84, size: 12, width: 300 },
          ],
        },
      ],
      { title: '会籍制度汇编', date: new Date('2027-01-01T00:00:00Z'), lang: 'zh-CN' },
    )

    const result = await extractDocumentLocally(
      { bytes: pdfBytes, filename: 'membership-rules.pdf', mime: 'application/pdf' },
      { cMapUrl: LOCAL_CMAP_URL, cMapPacked: true },
    )

    expect(result.kind).toBe('pdf')
    expect(result.status).toBe('READY')
    expect(result.pageCount).toBe(2)
    expect(result.pages).toHaveLength(2)
    expect(result.pages[0].page).toBe(1)
    expect(result.pages[0].text).toContain('第一页：会员退卡与转让规则说明')
    expect(result.pages[0].text).toContain('购卡七日内未开课可申请全额退款')
    expect(result.pages[1].page).toBe(2)
    expect(result.pages[1].text).toContain('第二页：普拉提私教课预约与改签规范')
    expect(result.pages[1].text).toContain('提前六小时免费改签')
  })

  test('detects SCANNED_NEEDS_OCR when a PDF has pages with average < 12 non-whitespace chars', async () => {
    // Real 2-page image-only PDF with zero text runs (simulates scanned document).
    const scannedPdf = await buildPdf(
      [
        {
          jpeg: MINIMAL_JPEG,
          pixelWidth: 1,
          pixelHeight: 1,
          width: 595,
          height: 842,
          text: [],
        },
        {
          jpeg: MINIMAL_JPEG,
          pixelWidth: 1,
          pixelHeight: 1,
          width: 595,
          height: 842,
          text: [{ text: '1', x: 36, baseline: 60, size: 10, width: 10 }],
        },
      ],
      { title: 'Scanned Contract', date: new Date('2027-01-01T00:00:00Z'), lang: 'zh-CN' },
    )

    const result = await extractPdfDocument(scannedPdf, {
      filename: 'scanned-contract.pdf',
      cMapUrl: LOCAL_CMAP_URL,
    })

    expect(result.kind).toBe('pdf')
    expect(result.status).toBe('SCANNED_NEEDS_OCR')
    expect(result.pageCount).toBe(2)
    expect(result.nonWhitespaceCharCount).toBeLessThan(24)
    expect(result.warnings.length).toBeGreaterThan(0)
  })

  test('detects ENCRYPTED status cleanly on PasswordException without throwing or hallucinating', async () => {
    class FakePasswordException extends Error {
      code = 1
      constructor() {
        super('No password given')
        this.name = 'PasswordException'
      }
    }

    const fakePdfJs: PdfJsModuleLike = {
      PasswordException: FakePasswordException,
      getDocument() {
        return {
          promise: Promise.reject(new FakePasswordException()),
          destroy: async () => {},
        }
      },
    }

    const result = await extractPdfDocument(enc.encode('%PDF-1.7 encrypted'), {
      filename: 'secret-ledger.pdf',
      loadPdfJs: async () => fakePdfJs,
    })

    expect(result.kind).toBe('pdf')
    expect(result.status).toBe('ENCRYPTED')
    expect(result.pageCount).toBe(0)
    expect(result.pages).toEqual([])
    expect(result.text).toBe('')
    expect(result.warnings.length).toBeGreaterThan(0)
  })
})

describe('Text, Audio Hook & Worker Protocol + AbortSignal', () => {
  test('enforces bounded UTF-8 text extraction limits and supports audio transcription hook', async () => {
    const md = await extractTextDocument(enc.encode('# 培训手册\n\n礼仪规范'), {
      filename: 'handbook.md',
    })
    expect(md.kind).toBe('markdown')
    expect(md.status).toBe('READY')
    expect(md.text).toContain('# 培训手册')

    await expect(
      extractTextDocument(new Uint8Array(2048), { filename: 'big.txt', maxBytes: 512 }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' })

    const audioRes = await extractDocumentLocally(
      { bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]), filename: 'meeting.wav', mime: 'audio/wav' },
      {
        transcribeAudio: async (_blob, filename) => {
          expect(filename).toBe('meeting.wav')
          return {
            text: '今天讨论了第二季度会员续费计划。',
            segments: [
              { start: 0, end: 4, text: '今天讨论了' },
              { start: 4, end: 11, text: '第二季度会员续费计划。' },
            ],
          }
        },
      },
    )
    expect(audioRes.kind).toBe('audio')
    expect(audioRes.status).toBe('READY')
    expect(audioRes.text).toContain('[00:00–00:04] 今天讨论了')
    expect(audioRes.segments).toHaveLength(2)
  })

  test('routes extraction through worker protocol and terminates immediately on AbortSignal', async () => {
    const terminated = vi.fn()
    const posted: DocExtractWorkerRequest[] = []

    const mockWorkerFactory = () => {
      const worker = {
        onmessage: null as ((event: MessageEvent<DocExtractWorkerResponse>) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        onmessageerror: null as (() => void) | null,
        postMessage(req: DocExtractWorkerRequest) {
          posted.push(req)
        },
        terminate: terminated,
      }
      return worker as unknown as Worker
    }

    const controller = new AbortController()
    const promise = extractDocumentLocally(
      { bytes: enc.encode('hello'), filename: 'notes.txt' },
      { workerFactory: mockWorkerFactory, signal: controller.signal },
    )

    controller.abort()
    await expect(promise).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'ABORTED',
    })
    expect(posted).toHaveLength(1)
    expect(terminated).toHaveBeenCalledTimes(1)
  })
})

describe('Resumable Chunked Upload Client (uploadFileResumable)', () => {
  test('streams 64 KiB SHA-256, resumes interrupted session by skipping uploaded chunks, and completes', async () => {
    // 260 KiB synthetic payload split into 3 chunks of 100 KiB (100 KiB, 100 KiB, 60 KiB).
    const payload = new Uint8Array(260 * 1024)
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31 + 7) & 0xff
    }
    const expectedSha256 = createHash('sha256').update(payload).digest('hex')

    const storedChunks = new Map<number, Uint8Array>()
    const requestLog: string[] = []
    let createdSessionId = 'upsess-test-001'
    let failChunk2Once = true

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      requestLog.push(`${method} ${url}`)

      if (method === 'POST' && url.endsWith('/api/files/uploads/init')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.sha256).toBe(expectedSha256)
        expect(body.sizeBytes).toBe(payload.byteLength)
        expect(body.totalChunks).toBe(3)
        return new Response(
          JSON.stringify({
            sessionId: createdSessionId,
            chunkSizeBytes: 100 * 1024,
            uploadedChunks: Array.from(storedChunks.keys()),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (method === 'GET' && url.endsWith(`/api/files/uploads/${createdSessionId}`)) {
        return new Response(
          JSON.stringify({
            sessionId: createdSessionId,
            chunkSizeBytes: 100 * 1024,
            uploadedChunks: Array.from(storedChunks.keys()).sort((a, b) => a - b),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      const chunkMatch = /\/api\/files\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(url)
      if (method === 'PUT' && chunkMatch) {
        const idx = Number.parseInt(chunkMatch[2], 10)
        if (idx === 2 && failChunk2Once) {
          failChunk2Once = false
          return new Response('simulated transient network drop', { status: 503 })
        }
        const chunkBytes =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(await new Response(init?.body).arrayBuffer())
        const headers = new Headers(init?.headers)
        const expectedChunkHash = createHash('sha256').update(chunkBytes).digest('hex')
        expect(headers.get('x-chunk-sha256')).toBe(expectedChunkHash)
        storedChunks.set(idx, chunkBytes)
        return new Response(JSON.stringify({ ok: true, index: idx }), { status: 200 })
      }

      if (method === 'POST' && url.endsWith(`/api/files/uploads/${createdSessionId}/complete`)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.sha256).toBe(expectedSha256)
        expect(storedChunks.size).toBe(3)
        // Reassemble and verify full payload byte-for-byte.
        const combined = new Uint8Array(payload.byteLength)
        let offset = 0
        for (let i = 0; i < 3; i++) {
          const part = storedChunks.get(i)!
          combined.set(part, offset)
          offset += part.byteLength
        }
        expect(createHash('sha256').update(combined).digest('hex')).toBe(expectedSha256)
        return new Response(
          JSON.stringify({ fileId: 'file-resumed-1', versionId: 'ver-resumed-1', sha256: expectedSha256 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(`Unexpected ${method} ${url}`, { status: 404 })
    }

    // Attempt 1: uploads chunks 0 and 1, fails on chunk 2 (network drop).
    let capturedSessionId: string | undefined
    await expect(
      uploadFileResumable(new Blob([payload], { type: 'application/pdf' }), {
        filename: 'large-manual.pdf',
        chunkSizeBytes: 100 * 1024,
        fetchImpl: mockFetch,
        onSessionCreated: (id) => {
          capturedSessionId = id
        },
      }),
    ).rejects.toMatchObject({
      name: 'DocumentExtractError',
      code: 'UPLOAD_FAILED',
    })

    expect(capturedSessionId).toBe(createdSessionId)
    expect(Array.from(storedChunks.keys()).sort()).toEqual([0, 1])

    // Attempt 2: resumes existing sessionId -> skips chunks 0 & 1 and uploads ONLY chunk 2!
    const progressEvents: UploadProgressInfo[] = []
    requestLog.length = 0

    const resumed = await uploadFileResumable(new Blob([payload], { type: 'application/pdf' }), {
      filename: 'large-manual.pdf',
      sessionId: capturedSessionId,
      chunkSizeBytes: 100 * 1024,
      fetchImpl: mockFetch,
      onProgress: (info) => progressEvents.push(info),
    })

    expect(resumed.sessionId).toBe(createdSessionId)
    expect(resumed.fileId).toBe('file-resumed-1')
    expect(resumed.sha256).toBe(expectedSha256)
    expect(resumed.skippedChunks).toEqual([0, 1])
    expect(resumed.uploadedChunks).toEqual([2])
    expect(requestLog).toEqual([
      `GET /api/files/uploads/${createdSessionId}`,
      `PUT /api/files/uploads/${createdSessionId}/chunks/2`,
      `POST /api/files/uploads/${createdSessionId}/complete`,
    ])
    expect(progressEvents.some((p) => p.phase === 'hashing')).toBe(true)
    expect(progressEvents.some((p) => p.phase === 'uploading' && p.skippedChunks === 2)).toBe(true)
    expect(progressEvents.at(-1)?.phase).toBe('done')
    expect(progressEvents.at(-1)?.fraction).toBe(1)
  })
})
