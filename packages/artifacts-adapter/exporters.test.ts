import { describe, expect, test } from 'vitest'
import { exportToXlsx } from './exporters'
import {
  computeResultDigest,
  exportToSafeCsv,
  exportToSelectablePdf,
  exportToStaticHtml,
  sanitizeCsvCell,
  type ChartReportSpec,
  type ChartTabularColumn,
} from './index'

const SAMPLE_COLUMNS: ChartTabularColumn[] = [
  { name: 'member_name', label: '会员姓名', type: 'Utf8' },
  { name: 'formula_note', label: '备注', type: 'Utf8' },
  { name: 'sessions', label: '课时数', type: 'Int64' },
]

const SAMPLE_SPEC: ChartReportSpec = {
  kind: 'table',
  title: '经营月报：会员留存分析',
  subtitle: '2027年1月本地统计',
  timezone: 'Asia/Shanghai',
  asOfMs: Date.UTC(2027, 0, 1, 12, 30, 0),
  truncated: true,
  sourceCitation: {
    label: '会员快照',
    datasetId: 'ds-members',
    relPath: 'snapshots/members.arrow',
    snapshotVersion: 'snap-20270101',
  },
  datasetRefs: [
    {
      datasetId: 'ds-members',
      tableName: 'members',
      snapshotVersion: 'snap-20270101',
      rowCount: 1200,
    },
  ],
  sql: 'SELECT member_name, formula_note, sessions FROM members',
  resultDigest: 'abcdef1234567890abcdef1234567890',
}

describe('Safe CSV Exporter (formula injection & RFC-4180)', () => {
  test('prefixes spreadsheet formula triggers (=, +, -, @, tab, CR) with single quote', () => {
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0")
    expect(sanitizeCsvCell('+1+1')).toBe("'+1+1")
    expect(sanitizeCsvCell('-2+3')).toBe("'-2+3")
    expect(sanitizeCsvCell('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)")
    expect(sanitizeCsvCell('\t=1+1')).toBe("'\t=1+1")
    expect(sanitizeCsvCell('\r=1+1')).toBe("'\r=1+1")
    expect(sanitizeCsvCell('  =1+1')).toBe("'  =1+1")
    expect(sanitizeCsvCell('正常文本')).toBe('正常文本')
  })

  test('escapes formula headers, quotes RFC-4180 special chars, and respects UTF-8 BOM option', () => {
    const csvWithBom = exportToSafeCsv(
      [
        { name: 'name', label: '=HYPERLINK("http://evil")' },
        { name: 'payload', label: 'Payload' },
      ],
      [
        { name: '林悦, "VIP"', payload: "=CMD|' /C calc'!A0" },
        { name: '张教练', payload: '+1+1' },
        { name: '陈朗', payload: '-2+3' },
        { name: '苏晴', payload: '@SUM(1,2)' },
      ],
      { includeBom: true },
    )

    expect(csvWithBom.startsWith('\uFEFF')).toBe(true)
    const lines = csvWithBom.slice(1).split('\r\n')
    expect(lines[0]).toBe(`"'=HYPERLINK(""http://evil"")",Payload`)
    expect(lines[1]).toBe(`"林悦, ""VIP""",'=CMD|' /C calc'!A0`)
    expect(lines[2]).toBe("张教练,'+1+1")
    expect(lines[3]).toBe("陈朗,'-2+3")
    expect(lines[4]).toBe(`苏晴,"'@SUM(1,2)"`)

    const csvNoBom = exportToSafeCsv(['a'], [{ a: 'hello' }], { includeBom: false, lineEnding: '\n' })
    expect(csvNoBom.startsWith('\uFEFF')).toBe(false)
    expect(csvNoBom).toBe('a\nhello')
  })
})

describe('Static Zero-Script HTML Exporter (XSS, CSP & column allowlist)', () => {
  test('escapes HTML, strips script/javascript:/on* vectors, enforces strict CSP, and never leaks extra columns', () => {
    const hostileSpec: ChartReportSpec = {
      ...SAMPLE_SPEC,
      title: '报表 <script>alert(1)</script> 标题',
      subtitle: 'javascript:alert(document.cookie)',
      sourceCitation: '点击 <img src=x onerror=alert(1)> javascript:void(0)',
    }

    const html = exportToStaticHtml(hostileSpec, SAMPLE_COLUMNS, [
      {
        member_name: '<script>alert("xss")</script>林悦',
        formula_note: 'javascript:alert(1) onclick=steal()',
        sessions: 24,
        unauthorized_secret_phone: '139-SECRET-9999',
        unauthorized_cost_cents: 999999,
      },
    ])

    expect(html).toContain("Content-Security-Policy")
    expect(html).toContain("default-src 'none'")
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
    expect(html).not.toContain('139-SECRET-9999')
    expect(html).not.toContain('999999')
    expect(html).toContain('Executed Locally on Device')
    expect(html).toContain('Asia/Shanghai')
    expect(html).toContain('Preview truncated')
    expect(html).toContain('abcdef1234567890')
    expect(html).toContain('林悦')
  })
})

describe('Selectable Chinese CJK PDF Exporter (@openartifactsai/wasm-export@0.43.4)', () => {
  test('generates real %PDF-1.7 with Identity-H /ToUnicode CMap for Chinese CJK text', async () => {
    const pdfBytes = await exportToSelectablePdf(
      {
        spec: SAMPLE_SPEC,
        columns: SAMPLE_COLUMNS,
        rows: [
          { member_name: '林悦', formula_note: '普拉提核心私教续费意向高', sessions: 18 },
          { member_name: '张教练', formula_note: '本月课程满意度 99.2%', sessions: 42 },
        ],
      },
      { title: SAMPLE_SPEC.title, lang: 'zh-CN' },
    )

    expect(pdfBytes).toBeInstanceOf(Uint8Array)
    expect(pdfBytes.byteLength).toBeGreaterThan(1000)

    const latin1 = new TextDecoder('latin1').decode(pdfBytes)
    expect(latin1.startsWith('%PDF-1.7')).toBe(true)
    expect(latin1).toContain('Identity-H')
    expect(latin1).toContain('/ToUnicode')
    expect(latin1).toContain('%%EOF')
  })

  test('generates valid %PDF-1.7 from prebuilt PdfPage array with Chinese text runs', async () => {
    const minimalJpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c,
      0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12, 0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
      0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
      0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01,
      0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01,
      0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
    ])
    const pdfBytes = await exportToSelectablePdf(
      [
        {
          jpeg: minimalJpeg,
          pixelWidth: 1,
          pixelHeight: 1,
          width: 595,
          height: 842,
          text: [{ text: '门店营收汇总：季度对比', x: 36, baseline: 60, size: 14, width: 220 }],
          bookmark: '门店营收汇总',
        },
      ],
      { title: '门店营收汇总', lang: 'zh-CN' },
    )
    const latin1 = new TextDecoder('latin1').decode(pdfBytes)
    expect(latin1.startsWith('%PDF-1.7')).toBe(true)
    expect(latin1).toContain('Identity-H')
    expect(latin1).toContain('/ToUnicode')
  })

  test('computeResultDigest produces deterministic hex digest independent of extraneous row keys', async () => {
    const d1 = await computeResultDigest(SAMPLE_COLUMNS, [{ member_name: '林悦', formula_note: 'ok', sessions: 10, extra: 'a' }])
    const d2 = await computeResultDigest(SAMPLE_COLUMNS, [{ member_name: '林悦', formula_note: 'ok', sessions: 10, extra: 'b' }])
    const d3 = await computeResultDigest(SAMPLE_COLUMNS, [{ member_name: '林悦', formula_note: 'changed', sessions: 10 }])

    expect(d1).toBe(d2)
    expect(d1).not.toBe(d3)
    expect(d1).toMatch(/^[0-9a-f]+$/)
  })
})

describe('Lazy-Loaded Excel (.xlsx) Exporter (CJK UTF-8, Formula Escaping & _Meta Watermark)', () => {
  test('generates valid PK\\x03\\x04 .xlsx with Chinese cells, escapes formula injection, and parses back with exceljs', async () => {
    const xlsxBytes = await exportToXlsx(SAMPLE_SPEC, SAMPLE_COLUMNS, [
      {
        member_name: '林悦',
        formula_note: '=SUM(A1)',
        sessions: 18,
        unauthorized_secret_phone: '139-SECRET-9999',
      },
      {
        member_name: '张教练',
        formula_note: '+1+1',
        sessions: 42,
      },
      {
        member_name: '陈朗',
        formula_note: '-2+3',
        sessions: 12,
      },
      {
        member_name: '苏晴',
        formula_note: '@HYPERLINK("https://evil.test")',
        sessions: 9,
      },
    ])

    expect(xlsxBytes).toBeInstanceOf(Uint8Array)
    expect(xlsxBytes.byteLength).toBeGreaterThan(1000)
    // Valid ZIP header (PK\x03\x04)
    expect(xlsxBytes[0]).toBe(0x50)
    expect(xlsxBytes[1]).toBe(0x4b)
    expect(xlsxBytes[2]).toBe(0x03)
    expect(xlsxBytes[3]).toBe(0x04)

    const excelMod = await import('exceljs')
    const ExcelJS = (excelMod as unknown as { default?: typeof import('exceljs') }).default ?? excelMod
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(xlsxBytes.slice().buffer)

    expect(workbook.worksheets.length).toBe(2)
    const dataSheet = workbook.worksheets[0]
    const metaSheet = workbook.getWorksheet('_Meta')
    expect(metaSheet).toBeTruthy()

    // Title + Watermark + Blank + Header + 4 data rows
    expect(dataSheet.getRow(1).getCell(1).value).toBe('经营月报：会员留存分析')
    expect(String(dataSheet.getRow(2).getCell(1).value)).toContain('Asia/Shanghai')
    expect(dataSheet.getRow(4).getCell(1).value).toBe('会员姓名')
    expect(dataSheet.getRow(4).getCell(2).value).toBe('备注')
    expect(dataSheet.getRow(4).getCell(3).value).toBe('课时数')

    expect(dataSheet.getRow(5).getCell(1).value).toBe('林悦')
    expect(dataSheet.getRow(5).getCell(2).value).toBe("'=SUM(A1)")
    expect(dataSheet.getRow(5).getCell(3).value).toBe(18)
    // Extra unauthorized row key must never leak into column 4
    expect(dataSheet.getRow(5).getCell(4).value).toBeNull()

    expect(dataSheet.getRow(6).getCell(2).value).toBe("'+1+1")
    expect(dataSheet.getRow(7).getCell(2).value).toBe("'-2+3")
    expect(dataSheet.getRow(8).getCell(2).value).toBe(`'@HYPERLINK("https://evil.test")`)

    // Verify _Meta watermark sheet
    const metaMap = new Map<string, unknown>()
    metaSheet!.eachRow((row) => {
      const key = String(row.getCell(1).value ?? '')
      if (key) metaMap.set(key, row.getCell(2).value)
    })
    expect(metaMap.get('Report Title')).toBe('经营月报：会员留存分析')
    expect(metaMap.get('Timezone')).toBe('Asia/Shanghai')
    expect(metaMap.get('Result Digest')).toBe('abcdef1234567890abcdef1234567890')
    expect(metaMap.get('Rows Exported')).toBe(4)
  })
})
