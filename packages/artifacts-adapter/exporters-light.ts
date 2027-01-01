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
