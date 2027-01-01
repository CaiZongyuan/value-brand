import {
  PAPER,
  browserDrawing,
  cleanSvg,
  documentFonts,
  elementSvg,
  flowPages,
  groupLines,
  measureLinks,
  measureWords,
  pageLinks,
  pageRuns,
  rasterize,
  type Paper,
} from '@openartifactsai/export-kit'
import {
  PT_PER_PX,
  buildPdf,
  optimizePng,
  type PdfPage,
  type PdfTextRun,
} from '@openartifactsai/wasm-export'
import type {
  ChartReportSpec,
  ChartSourceCitation,
  ChartTabularColumn,
  ChartTabularRow,
} from './types'

export interface CsvExportOptions {
  includeBom?: boolean
  delimiter?: string
  lineEnding?: '\r\n' | '\n'
}

export interface PngExportOptions {
  scale?: number
  background?: string
  optimizeLevel?: number
}

export interface PngExportResult {
  bytes: Uint8Array
  mimeType: 'image/png'
  width: number
  height: number
}

export interface StructuredPdfReportInput {
  spec: ChartReportSpec
  columns: readonly ChartTabularColumn[]
  rows: readonly ChartTabularRow[]
  jpeg?: Uint8Array
  jpegPixelWidth?: number
  jpegPixelHeight?: number
}

export interface SelectablePdfExportOptions {
  title?: string
  date?: Date
  lang?: string
  paper?: Paper
  scale?: number
  quality?: number
  background?: string
}

// Valid 1x1 light-paper JPEG used as page backdrop when exporting structured reports or headless PDFs.
const MINIMAL_PAPER_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c,
  0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12, 0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
  0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01,
  0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01,
  0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
])

const FORMULA_INJECTION_RE = /^[=+\-@\t\r]|^[\s]+[=+\-@]/

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Date) return value.toISOString()
  return JSON.stringify(value)
}

export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  const text = cellToString(value)
  if (FORMULA_INJECTION_RE.test(text)) {
    return `'${text}`
  }
  return text
}

function quoteCsvCell(cell: string, delimiter: string): string {
  if (cell.includes('"') || cell.includes(delimiter) || cell.includes('\r') || cell.includes('\n')) {
    return `"${cell.replaceAll('"', '""')}"`
  }
  return cell
}

export function exportToSafeCsv(
  columns: readonly (string | ChartTabularColumn)[],
  rows: readonly ChartTabularRow[],
  opts?: CsvExportOptions,
): string {
  const delimiter = opts?.delimiter ?? ','
  const lineEnding = opts?.lineEnding ?? '\r\n'
  const includeBom = opts?.includeBom ?? true

  const normalizedCols = columns.map((col) =>
    typeof col === 'string' ? { name: col, label: col } : { name: col.name, label: col.label ?? col.name },
  )

  const headerLine = normalizedCols
    .map((col) => quoteCsvCell(sanitizeCsvCell(col.label), delimiter))
    .join(delimiter)

  const bodyLines = rows.map((row) =>
    normalizedCols
      .map((col) => quoteCsvCell(sanitizeCsvCell(row[col.name]), delimiter))
      .join(delimiter),
  )

  const csv = [headerLine, ...bodyLines].join(lineEnding)
  return includeBom ? `\uFEFF${csv}` : csv
}

function sanitizeXlsxCellValue(value: unknown): string | number | boolean {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return sanitizeCsvCell(value)
}

function sanitizeWorksheetName(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\\/?*[\]:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31)
  if (!cleaned || cleaned.toLowerCase() === '_meta') return 'Report'
  return cleaned
}

function estimateDisplayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x2e80 ? 2 : 1
  }
  return width
}

export async function exportToXlsx(
  spec: ChartReportSpec,
  columns: readonly ChartTabularColumn[],
  rows: readonly ChartTabularRow[],
): Promise<Uint8Array> {
  const excelMod = (await import('exceljs')) as unknown as {
    Workbook?: typeof import('exceljs').Workbook
    default?: { Workbook?: typeof import('exceljs').Workbook }
  }
  const WorkbookCtor =
    excelMod.Workbook ??
    excelMod.default?.Workbook ??
    (globalThis as unknown as { ExcelJS?: { Workbook?: typeof import('exceljs').Workbook } }).ExcelJS
      ?.Workbook
  if (!WorkbookCtor) {
    throw new Error('Failed to load ExcelJS Workbook constructor.')
  }

  const workbook = new WorkbookCtor()
  workbook.creator = 'Value Brand Local Analytics'
  workbook.created = new Date(spec.asOfMs)
  workbook.modified = new Date(spec.asOfMs)

  const sheetName = sanitizeWorksheetName(spec.title)
  const sheet = workbook.addWorksheet(sheetName)
  const watermark = formatAsOfWatermark(spec.asOfMs, spec.timezone)
  const citation = formatSourceCitation(spec.sourceCitation)

  const titleRow = sheet.addRow([sanitizeCsvCell(spec.title)])
  titleRow.font = { name: 'Inter', size: 13, color: { argb: 'FF1B2130' } }
  titleRow.height = 24

  const subtitleParts = [
    'Executed Locally on Device',
    `As of: ${watermark}`,
    spec.subtitle ? sanitizeCsvCell(spec.subtitle) : '',
  ].filter(Boolean)
  const metaBannerRow = sheet.addRow([subtitleParts.join(' · ')])
  metaBannerRow.font = { name: 'Inter', size: 10, color: { argb: 'FF586074' } }

  sheet.addRow([])

  const headerLabels = columns.map((col) => sanitizeCsvCell(col.label ?? col.name))
  const headerRow = sheet.addRow(headerLabels)
  headerRow.font = { name: 'Inter', size: 11, bold: true, color: { argb: 'FF1B2130' } }
  headerRow.height = 22
  headerRow.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFE6F0FE' },
    }
    cell.border = {
      bottom: { style: 'thin', color: { argb: 'FFA9C8FA' } },
    }
  })

  const maxWidths = headerLabels.map((label) => estimateDisplayWidth(label))

  // Iterate strictly over declared columns so unauthorized extra row keys are never leaked.
  for (const row of rows) {
    const values = columns.map((col, idx) => {
      const sanitized = sanitizeXlsxCellValue(row[col.name])
      const w = estimateDisplayWidth(String(sanitized))
      if (w > maxWidths[idx]) maxWidths[idx] = w
      return sanitized
    })
    sheet.addRow(values)
  }

  columns.forEach((_col, idx) => {
    const column = sheet.getColumn(idx + 1)
    column.width = Math.max(12, Math.min(48, (maxWidths[idx] ?? 12) + 4))
  })

  const metaSheet = workbook.addWorksheet('_Meta')
  const metaHeader = metaSheet.addRow(['Field', 'Value'])
  metaHeader.font = { name: 'Inter', size: 11, bold: true, color: { argb: 'FF1B2130' } }
  metaHeader.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFF2F4F8' },
    }
  })

  const datasetsLine = spec.datasetRefs
    .map((ref) => `${ref.tableName}${ref.snapshotVersion ? `@${ref.snapshotVersion}` : ''}`)
    .join(', ')

  const metaRows: Array<[string, string | number]> = [
    ['Report Title', sanitizeCsvCell(spec.title)],
    ['Subtitle', sanitizeCsvCell(spec.subtitle ?? '')],
    ['Execution', 'Executed Locally on Device'],
    ['As Of', sanitizeCsvCell(watermark)],
    ['Timezone', sanitizeCsvCell(spec.timezone)],
    ['As Of Epoch (ms)', spec.asOfMs],
    ['Truncated', spec.truncated ? 'true' : 'false'],
    ['Rows Exported', rows.length],
    ['Result Digest', sanitizeCsvCell(spec.resultDigest)],
    ['Datasets', sanitizeCsvCell(datasetsLine)],
    ['Source Citation', sanitizeCsvCell(citation)],
    ['SQL', sanitizeCsvCell(spec.sql)],
  ]
  for (const [k, v] of metaRows) {
    metaSheet.addRow([k, v])
  }
  metaSheet.getColumn(1).width = 22
  metaSheet.getColumn(2).width = 64

  const buffer = await workbook.xlsx.writeBuffer()
  return buffer instanceof Uint8Array ? new Uint8Array(buffer) : new Uint8Array(buffer as ArrayBuffer)
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('`', '&#96;')
}

function scrubDangerousHtmlText(value: unknown): string {
  let text = cellToString(value)
  text = text.replace(/<\s*\/?\s*script\b[^>]*>/gi, '')
  text = text.replace(/\b(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, '[blocked-uri]:')
  text = text.replace(/\bon[a-z]+\s*=/gi, 'data-blocked-handler=')
  return escapeHtml(text)
}

export function formatAsOfWatermark(asOfMs: number, timezone: string): string {
  const date = new Date(asOfMs)
  try {
    const formatted = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
    return `${formatted} (${timezone || 'UTC'})`
  } catch {
    return `${date.toISOString()} (${timezone || 'UTC'})`
  }
}

export function formatSourceCitation(citation?: string | ChartSourceCitation): string {
  if (!citation) return ''
  if (typeof citation === 'string') return citation
  const parts = [citation.label]
  if (citation.relPath) parts.push(citation.relPath)
  if (citation.heading) parts.push(citation.heading)
  if (citation.lineRange) parts.push(citation.lineRange)
  else if (citation.page !== undefined) parts.push(`p.${citation.page}`)
  if (citation.snapshotVersion) parts.push(`snapshot:${citation.snapshotVersion}`)
  return parts.filter(Boolean).join(' · ')
}

export function exportToStaticHtml(
  spec: ChartReportSpec,
  columns: readonly ChartTabularColumn[],
  rows: readonly ChartTabularRow[],
): string {
  const safeTitle = scrubDangerousHtmlText(spec.title)
  const safeSubtitle = spec.subtitle ? scrubDangerousHtmlText(spec.subtitle) : ''
  const watermark = scrubDangerousHtmlText(formatAsOfWatermark(spec.asOfMs, spec.timezone))
  const citationText = formatSourceCitation(spec.sourceCitation)
  const safeCitation = citationText ? scrubDangerousHtmlText(citationText) : ''
  const safeDigest = scrubDangerousHtmlText(spec.resultDigest)
  const safeDefinition = spec.definitionNote ? scrubDangerousHtmlText(spec.definitionNote) : ''
  const datasetsLine = spec.datasetRefs
    .map((ref) => scrubDangerousHtmlText(`${ref.tableName}${ref.snapshotVersion ? `@${ref.snapshotVersion}` : ''}`))
    .join(', ')

  const metricsHtml =
    spec.metrics && spec.metrics.length > 0
      ? `<section class="metrics" aria-label="Summary metrics">${spec.metrics
          .map(
            (item) =>
              `<article class="metric"><span class="metric-label">${scrubDangerousHtmlText(item.label)}</span><strong class="metric-value">${scrubDangerousHtmlText(item.formattedValue ?? item.value)}${item.unit ? ` ${scrubDangerousHtmlText(item.unit)}` : ''}</strong>${item.delta ? `<span class="metric-delta">${scrubDangerousHtmlText(item.delta)}</span>` : ''}</article>`,
          )
          .join('')}</section>`
      : ''

  const truncationHtml = spec.truncated
    ? `<div class="notice" role="status">Preview truncated: displaying the first ${rows.length} rows. Re-run with tighter filters for complete results.</div>`
    : ''

  const headerCells = columns
    .map((col) => `<th scope="col">${scrubDangerousHtmlText(col.label ?? col.name)}</th>`)
    .join('')

  // Iterate strictly over declared columns so unauthorized extra row properties are never leaked.
  const bodyRows = rows
    .map(
      (row) =>
        `<tr>${columns.map((col) => `<td>${scrubDangerousHtmlText(row[col.name])}</td>`).join('')}</tr>`,
    )
    .join('')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none';" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #FAFBFD;
      --cloud: #F2F4F8;
      --ink: #1B2130;
      --ink-2: #586074;
      --ink-3: #9198A9;
      --hair: rgba(27, 33, 48, .10);
      --sky-600: #3F7BE0;
      --sky-100: #E6F0FE;
      --leaf: #4FAE86;
      --pollen: #F2B53A;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 24px 40px;
      background: linear-gradient(180deg, #E9F0F5 0%, var(--paper) 180px);
      color: var(--ink);
      font: 400 14px/1.6 Inter, 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif;
    }
    .sheet {
      max-width: 980px;
      margin: 0 auto;
      padding: 24px 28px;
      border-radius: 22px;
      background: rgba(255, 255, 255, .92);
      border: 1px solid var(--hair);
    }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .pill {
      display: inline-flex; align-items: center; padding: 3px 10px;
      border-radius: 999px; font-size: 12px; font-weight: 500;
      background: var(--cloud); color: var(--ink-2);
    }
    .pill.local { background: rgba(79, 174, 134, .16); color: #2B7A59; }
    h1 { margin: 0 0 6px; font-size: 24px; line-height: 32px; font-weight: 500; }
    .subtitle { margin: 0 0 16px; color: var(--ink-2); }
    .metrics {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px; margin: 16px 0;
    }
    .metric {
      padding: 14px 16px; border-radius: 16px; background: var(--cloud);
      display: flex; flex-direction: column; gap: 4px;
    }
    .metric-label { font-size: 12px; color: var(--ink-2); font-weight: 500; }
    .metric-value { font-size: 22px; font-weight: 500; font-variant-numeric: tabular-nums; }
    .metric-delta { font-size: 12px; color: var(--sky-600); }
    .notice {
      margin: 14px 0; padding: 10px 14px; border-radius: 14px;
      background: rgba(242, 181, 58, .20); color: #704B00; font-size: 13px;
    }
    .table-wrap { overflow-x: auto; margin-top: 16px; border: 1px solid var(--hair); border-radius: 16px; }
    table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    th, td { padding: 10px 12px; text-align: start; border-bottom: 1px solid var(--hair); }
    th { background: var(--cloud); font-size: 12.5px; font-weight: 500; color: var(--ink-2); }
    tr:last-child td { border-bottom: 0; }
    footer {
      margin-top: 18px; padding-top: 12px; border-top: 1px solid var(--hair);
      font-size: 12px; color: var(--ink-3); display: flex; flex-wrap: wrap; gap: 8px 18px;
    }
  </style>
</head>
<body>
  <main class="sheet">
    <div class="badges">
      <span class="pill local">Executed Locally on Device</span>
      <span class="pill">As of: ${watermark}</span>
      ${datasetsLine ? `<span class="pill">Datasets: ${datasetsLine}</span>` : ''}
    </div>
    <h1>${safeTitle}</h1>
    ${safeSubtitle ? `<p class="subtitle">${safeSubtitle}</p>` : ''}
    ${safeDefinition ? `<p class="subtitle">${safeDefinition}</p>` : ''}
    ${metricsHtml}
    ${truncationHtml}
    <div class="table-wrap">
      <table>
        <thead><tr>${headerCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
    <footer>
      ${safeCitation ? `<span>Citation: ${safeCitation}</span>` : ''}
      <span>Result digest: ${safeDigest}</span>
      <span>Rows exported: ${rows.length}</span>
    </footer>
  </main>
</body>
</html>`
}

async function captureElementAsBlob(
  element: HTMLElement,
  width: number,
  height: number,
  options: { scale: number; type: 'image/png' | 'image/jpeg'; quality?: number; background: string },
): Promise<Blob> {
  const doc = element.ownerDocument
  let fontCss = ''
  try {
    const fonts = await documentFonts(doc)
    fontCss = fonts.css
  } catch {
    fontCss = ''
  }

  try {
    const svg = await browserDrawing(element, width, height, 0, fontCss)
    return await rasterize(svg, width, height, {
      scale: options.scale,
      type: options.type,
      quality: options.quality,
      background: options.background,
    })
  } catch {
    const svgDoc = await elementSvg(element, { x: 0, y: 0, width, height }, { fontCss })
    cleanSvg(svgDoc.documentElement)
    const serialized = new XMLSerializer().serializeToString(svgDoc.documentElement)
    return await rasterize(serialized, width, height, {
      scale: options.scale,
      type: options.type,
      quality: options.quality,
      background: options.background,
    })
  }
}

export async function exportToPng(element: HTMLElement, opts?: PngExportOptions): Promise<PngExportResult> {
  const rect = element.getBoundingClientRect()
  const width = Math.max(1, Math.round(rect.width || element.scrollWidth || 800))
  const height = Math.max(1, Math.round(rect.height || element.scrollHeight || 480))
  const scale = opts?.scale ?? 2
  const background = opts?.background ?? '#FAFBFD'

  const blob = await captureElementAsBlob(element, width, height, {
    scale,
    type: 'image/png',
    background,
  })
  const raw = new Uint8Array(await blob.arrayBuffer())
  const optimized = await optimizePng(raw, { level: opts?.optimizeLevel ?? 9 })
  return {
    bytes: optimized,
    mimeType: 'image/png',
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  }
}

function isPdfPageArray(input: unknown): input is readonly PdfPage[] {
  return Array.isArray(input)
}

function isStructuredReportInput(input: unknown): input is StructuredPdfReportInput {
  return (
    typeof input === 'object' &&
    input !== null &&
    'spec' in input &&
    'columns' in input &&
    'rows' in input
  )
}

function estimateTextWidthPt(text: string, sizePt: number): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e80 ? 1.0 : 0.56
  }
  return Math.max(sizePt * 0.5, Math.round(units * sizePt * 100) / 100)
}

function buildStructuredPdfPages(input: StructuredPdfReportInput, paper: Paper): PdfPage[] {
  const pagePx = PAPER[paper]
  const pageWidthPt = pagePx.width * PT_PER_PX
  const pageHeightPt = pagePx.height * PT_PER_PX
  const marginX = 36
  const marginTop = 44
  const marginBottom = 42
  const maxWidth = pageWidthPt - marginX * 2
  const jpeg = input.jpeg ?? MINIMAL_PAPER_JPEG
  const pixelWidth = input.jpegPixelWidth ?? 1
  const pixelHeight = input.jpegPixelHeight ?? 1

  const lines: Array<{ text: string; size: number; step: number }> = []
  lines.push({ text: input.spec.title, size: 16, step: 24 })
  if (input.spec.subtitle) {
    lines.push({ text: input.spec.subtitle, size: 11, step: 17 })
  }
  lines.push({
    text: `端侧本地执行 · 数据水位 ${formatAsOfWatermark(input.spec.asOfMs, input.spec.timezone)}`,
    size: 9.5,
    step: 15,
  })
  const citation = formatSourceCitation(input.spec.sourceCitation)
  if (citation) {
    lines.push({ text: `来源：${citation}`, size: 9.5, step: 15 })
  }
  if (input.spec.truncated) {
    lines.push({ text: `注：当前仅导出前 ${input.rows.length} 行预览数据`, size: 9.5, step: 15 })
  }
  if (input.spec.metrics && input.spec.metrics.length > 0) {
    const metricSummary = input.spec.metrics
      .map((m) => `${m.label}: ${m.formattedValue ?? m.value}${m.unit ? ` ${m.unit}` : ''}`)
      .join('  |  ')
    lines.push({ text: metricSummary, size: 10.5, step: 18 })
  }

  const headerLine = input.columns.map((c) => c.label ?? c.name).join('   |   ')
  lines.push({ text: headerLine, size: 10, step: 18 })

  for (const row of input.rows) {
    const rowLine = input.columns.map((c) => cellToString(row[c.name])).join('   |   ')
    lines.push({ text: rowLine, size: 9.5, step: 15 })
  }

  lines.push({ text: `摘要哈希：${input.spec.resultDigest}`, size: 8.5, step: 14 })

  const pages: PdfPage[] = []
  let currentRuns: PdfTextRun[] = []
  let y = marginTop

  for (const line of lines) {
    if (y + line.step > pageHeightPt - marginBottom && currentRuns.length > 0) {
      pages.push({
        jpeg,
        pixelWidth,
        pixelHeight,
        width: pageWidthPt,
        height: pageHeightPt,
        text: currentRuns,
        bookmark: pages.length === 0 ? input.spec.title : undefined,
      })
      currentRuns = []
      y = marginTop
    }
    const cleanText = line.text.trim()
    if (cleanText) {
      currentRuns.push({
        text: cleanText,
        x: marginX,
        baseline: y,
        size: line.size,
        width: Math.min(maxWidth, estimateTextWidthPt(cleanText, line.size)),
      })
    }
    y += line.step
  }

  pages.push({
    jpeg,
    pixelWidth,
    pixelHeight,
    width: pageWidthPt,
    height: pageHeightPt,
    text: currentRuns,
    bookmark: pages.length === 0 ? input.spec.title : undefined,
  })

  return pages
}

async function buildDomPdfPages(element: HTMLElement, opts?: SelectablePdfExportOptions): Promise<PdfPage[]> {
  const paper = opts?.paper ?? 'a4'
  const scale = opts?.scale ?? 2
  const quality = opts?.quality ?? 0.9
  const background = opts?.background ?? '#FAFBFD'

  const rect = element.getBoundingClientRect()
  const widthPx = Math.max(1, Math.round(rect.width || element.scrollWidth || PAPER[paper].width))
  const heightPx = Math.max(1, Math.round(rect.height || element.scrollHeight || PAPER[paper].height))
  const pageHeightPx = Math.round((PAPER[paper].height / PAPER[paper].width) * widthPx)

  const words = measureWords(element, { origin: 'root', drawnWithin: element, brokenWord: 'extent' })
  const textLines = groupLines(words)
  const links = measureLinks(element, { origin: 'root', drawnWithin: element, drawnOnly: true })
  const bands = textLines.map((line) => [line.top, line.bottom] as const)
  const slices = flowPages({ contentHeight: heightPx, bands, blocks: [] }, pageHeightPx)
  const effectiveSlices = slices.length > 0 ? slices : [{ top: 0, bottom: heightPx, offset: 0 }]

  let pageJpeg: Uint8Array = MINIMAL_PAPER_JPEG
  let pixelWidth = 1
  let pixelHeight = 1
  try {
    const blob = await captureElementAsBlob(element, widthPx, heightPx, {
      scale,
      type: 'image/jpeg',
      quality,
      background,
    })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      pageJpeg = bytes
      pixelWidth = Math.round(widthPx * scale)
      pixelHeight = Math.round(heightPx * scale)
    }
  } catch {
    // Fallback to clean paper JPEG in headless environments while preserving selectable text runs.
  }

  return effectiveSlices.map((slice, idx) => {
    const runs = pageRuns(textLines, slice, widthPx, PT_PER_PX)
    const fallbackRuns: PdfTextRun[] =
      runs.length > 0
        ? runs
        : (element.textContent ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 60)
            .map((text, lineIdx) => ({
              text,
              x: 36,
              baseline: 48 + lineIdx * 16,
              size: 10,
              width: Math.min(widthPx * PT_PER_PX - 72, estimateTextWidthPt(text, 10)),
            }))

    return {
      jpeg: pageJpeg,
      pixelWidth,
      pixelHeight,
      width: widthPx * PT_PER_PX,
      height: Math.max(pageHeightPx, slice.bottom - slice.top) * PT_PER_PX,
      text: fallbackRuns,
      links: pageLinks(links, slice, widthPx, PT_PER_PX),
      bookmark: idx === 0 ? opts?.title : undefined,
    }
  })
}

export async function exportToSelectablePdf(
  elementOrPages: HTMLElement | readonly PdfPage[] | StructuredPdfReportInput,
  opts?: SelectablePdfExportOptions,
): Promise<Uint8Array> {
  const paper = opts?.paper ?? 'a4'
  let pages: readonly PdfPage[]
  let inferredTitle = opts?.title
  let inferredDate = opts?.date

  if (isPdfPageArray(elementOrPages)) {
    pages = elementOrPages
  } else if (isStructuredReportInput(elementOrPages)) {
    pages = buildStructuredPdfPages(elementOrPages, paper)
    inferredTitle = inferredTitle ?? elementOrPages.spec.title
    inferredDate = inferredDate ?? new Date(elementOrPages.spec.asOfMs)
  } else {
    pages = await buildDomPdfPages(elementOrPages, opts)
  }

  return buildPdf(pages, {
    title: inferredTitle ?? 'Analytics Report',
    date: inferredDate ?? new Date(),
    lang: opts?.lang ?? 'zh-CN',
  })
}

export async function computeResultDigest(
  columns: readonly ChartTabularColumn[],
  rows: readonly ChartTabularRow[],
): Promise<string> {
  const canonical = JSON.stringify({
    columns: columns.map((c) => c.name),
    rows: rows.map((row) => columns.map((c) => row[c.name] ?? null)),
  })
  const bytes = new TextEncoder().encode(canonical)
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    } catch {
      // Fall through to deterministic fallback.
    }
  }
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (const byte of bytes) {
    h1 ^= byte
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= byte + 31
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function triggerArtifactDownload(payload: Uint8Array | string, filename: string, mimeType: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return
  }
  const part = typeof payload === 'string' ? payload : new Uint8Array(payload)
  const blob = new Blob([part], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}
