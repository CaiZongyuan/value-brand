'use client'

import { useId, useMemo, useRef, useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@ui-sdk/react/menu'
import { FiolyDataTable, type FiolyColumn } from '../ui/DataTable'
import { t, useLocale } from '../ui/i18n'
import { ChevronDown, Clock3, Download, ListPlus, RefreshCw, Sparkles } from '../ui/icons'
import {
  exportToSafeCsv,
  exportToStaticHtml,
  formatAsOfWatermark,
  formatSourceCitation,
  triggerArtifactDownload,
} from './exporters-light'
import type {
  ArtifactExportFormat,
  ChartMetricItem,
  ChartReportSpec,
  ChartTabularColumn,
  ChartTabularRow,
  FollowUpCommandProposal,
} from './types'

const FIOLY_CHART_PALETTE = ['#3F7BE0', '#4FAE86', '#F2B53A', '#E66A78', '#5B95F2', '#7BA8EC'] as const
const DEFAULT_STALE_MS = 5 * 60 * 1000

export interface ChartReportViewProps {
  spec: ChartReportSpec
  columns: readonly ChartTabularColumn[]
  rows: readonly ChartTabularRow[]
  nowMs?: number
  onRefresh?: () => void | Promise<void>
  refreshing?: boolean
  onProposeFollowUp?: (proposal: FollowUpCommandProposal) => void
  onExport?: (format: ArtifactExportFormat, payload: Uint8Array | string, filename: string) => void
  onExportError?: (error: Error) => void
  className?: string
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.replaceAll(',', ''))
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function formatNumber(value: number, unit?: string): string {
  const formatted = Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 2 })
  return unit ? `${formatted} ${unit}` : formatted
}

function resolveFields(spec: ChartReportSpec, columns: readonly ChartTabularColumn[]) {
  const firstCol = columns[0]?.name
  const numericCol =
    columns.find((col) => col.name !== firstCol && /int|float|double|decimal|num|big/i.test(col.type ?? ''))?.name ??
    columns[1]?.name ??
    firstCol
  return {
    xField: spec.xField ?? firstCol ?? 'label',
    yField: spec.yField ?? numericCol ?? 'value',
  }
}

function deriveMetrics(spec: ChartReportSpec, columns: readonly ChartTabularColumn[], rows: readonly ChartTabularRow[]): readonly ChartMetricItem[] {
  if (spec.metrics && spec.metrics.length > 0) return spec.metrics
  const firstRow = rows[0]
  if (!firstRow) return []
  return columns.slice(0, 6).map((col, idx) => {
    const raw = firstRow[col.name]
    const tones: Array<'sky' | 'leaf' | 'pollen' | 'rose'> = ['sky', 'leaf', 'pollen', 'rose']
    return {
      id: col.name,
      label: col.label ?? col.name,
      value: typeof raw === 'number' || typeof raw === 'string' ? raw : String(raw ?? '—'),
      unit: spec.unit,
      tone: tones[idx % tones.length],
    }
  })
}

function sanitizeFilename(title: string, ext: string): string {
  const base = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 64)
  return `${base || 'analytics-report'}.${ext}`
}

function buildFollowUpProposal(
  spec: ChartReportSpec,
  columns: readonly ChartTabularColumn[],
  rows: readonly ChartTabularRow[],
): FollowUpCommandProposal {
  const primaryCol = columns[0]?.name
  const secondaryCol = columns[1]?.name
  const suggestedItems = rows.slice(0, 5).map((row, idx) => {
    const label = primaryCol ? String(row[primaryCol] ?? `#${idx + 1}`) : `Item ${idx + 1}`
    const metric = secondaryCol ? `${secondaryCol}: ${String(row[secondaryCol] ?? '')}` : ''
    return {
      title: t(`跟进：${label}`, `Follow up: ${label}`),
      summary: metric || t(`来自报表「${spec.title}」`, `From report "${spec.title}"`),
      entityRef: label,
    }
  })

  return {
    proposalId: `prop-${spec.resultDigest.slice(0, 10) || 'local'}-${spec.asOfMs}`,
    commandId: 'task.create',
    title: t(`基于「${spec.title}」创建跟进任务`, `Create follow-up tasks from "${spec.title}"`),
    rationale: t(
      `依据本地聚合结果（${rows.length} 行，摘要 ${spec.resultDigest.slice(0, 8)}）生成受控命令提案，需经 CommandGateway 与人工审批，不直接写回业务库。`,
      `Structured proposal from local query (${rows.length} rows, digest ${spec.resultDigest.slice(0, 8)}); routes through CommandGateway and human approval without SQL write-back.`,
    ),
    sourceReportTitle: spec.title,
    sourceResultDigest: spec.resultDigest,
    asOfMs: spec.asOfMs,
    datasetRefs: spec.datasetRefs,
    suggestedItems,
  }
}

function BarChartSvg({
  title,
  data,
  unit,
}: {
  title: string
  data: ReadonlyArray<{ label: string; value: number }>
  unit?: string
}) {
  const width = 640
  const height = 260
  const padLeft = 56
  const padRight = 24
  const padTop = 24
  const padBottom = 46
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom
  const maxVal = Math.max(1, ...data.map((d) => Math.max(0, d.value)))
  const barStep = plotW / Math.max(1, data.length)
  const barW = Math.max(16, Math.min(54, barStep * 0.56))

  return (
    <div className="vb-report-chart-wrap">
      <svg
        className="vb-report-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${title} ${t('柱状图', 'bar chart')}`}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = padTop + plotH * (1 - ratio)
          return (
            <g key={ratio}>
              <line x1={padLeft} y1={y} x2={width - padRight} y2={y} stroke="rgba(27,33,48,0.08)" strokeWidth="1" />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#9198A9">
                {Math.round(maxVal * ratio)}
              </text>
            </g>
          )
        })}
        {data.map((item, idx) => {
          const clamped = Math.max(0, item.value)
          const h = (clamped / maxVal) * plotH
          const x = padLeft + idx * barStep + (barStep - barW) / 2
          const y = padTop + plotH - h
          const color = FIOLY_CHART_PALETTE[idx % FIOLY_CHART_PALETTE.length]
          return (
            <g key={`${item.label}-${idx}`}>
              <rect x={x} y={y} width={barW} height={Math.max(2, h)} rx="8" fill={color} opacity="0.92">
                <title>{`${item.label}: ${formatNumber(item.value, unit)}`}</title>
              </rect>
              <text x={x + barW / 2} y={y - 6} textAnchor="middle" fontSize="11" fontWeight="500" fill="#1B2130">
                {formatNumber(item.value)}
              </text>
              <text x={x + barW / 2} y={height - 18} textAnchor="middle" fontSize="11.5" fill="#586074">
                {item.label.length > 10 ? `${item.label.slice(0, 9)}…` : item.label}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function LineChartSvg({
  title,
  data,
  unit,
}: {
  title: string
  data: ReadonlyArray<{ label: string; value: number }>
  unit?: string
}) {
  const gradId = useId()
  const width = 640
  const height = 260
  const padLeft = 56
  const padRight = 28
  const padTop = 24
  const padBottom = 46
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom
  const maxVal = Math.max(1, ...data.map((d) => d.value))
  const minVal = Math.min(0, ...data.map((d) => d.value))
  const span = Math.max(1, maxVal - minVal)

  const points = data.map((item, idx) => {
    const x = data.length <= 1 ? padLeft + plotW / 2 : padLeft + (idx / (data.length - 1)) * plotW
    const y = padTop + plotH - ((item.value - minVal) / span) * plotH
    return { ...item, x, y }
  })

  const polylinePoints = points.map((p) => `${p.x},${p.y}`).join(' ')
  const areaPath =
    points.length > 1
      ? `M ${points[0].x} ${padTop + plotH} L ${points.map((p) => `${p.x} ${p.y}`).join(' L ')} L ${points.at(-1)!.x} ${padTop + plotH} Z`
      : ''

  return (
    <div className="vb-report-chart-wrap">
      <svg
        className="vb-report-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${title} ${t('折线图', 'line chart')}`}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#5B95F2" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#5B95F2" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = padTop + plotH * (1 - ratio)
          const tick = minVal + span * ratio
          return (
            <g key={ratio}>
              <line x1={padLeft} y1={y} x2={width - padRight} y2={y} stroke="rgba(27,33,48,0.08)" strokeWidth="1" />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#9198A9">
                {Math.round(tick)}
              </text>
            </g>
          )
        })}
        {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {points.length > 1 && (
          <polyline
            fill="none"
            stroke="#3F7BE0"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polylinePoints}
          />
        )}
        {points.map((point, idx) => (
          <g key={`${point.label}-${idx}`}>
            <circle cx={point.x} cy={point.y} r="4.5" fill="#FAFBFD" stroke="#3F7BE0" strokeWidth="2.5">
              <title>{`${point.label}: ${formatNumber(point.value, unit)}`}</title>
            </circle>
            <text x={point.x} y={height - 18} textAnchor="middle" fontSize="11.5" fill="#586074">
              {point.label.length > 10 ? `${point.label.slice(0, 9)}…` : point.label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  )
}

function PieChartSvg({
  title,
  data,
  unit,
}: {
  title: string
  data: ReadonlyArray<{ label: string; value: number }>
  unit?: string
}) {
  const positives = data.filter((d) => d.value > 0)
  const total = positives.reduce((acc, item) => acc + item.value, 0) || 1
  const cx = 120
  const cy = 120
  const r = 84

  let angle = -Math.PI / 2
  const slices = positives.map((item, idx) => {
    const share = item.value / total
    const sweep = share * Math.PI * 2
    const startAngle = angle
    const endAngle = angle + sweep
    angle = endAngle
    const x1 = cx + r * Math.cos(startAngle)
    const y1 = cy + r * Math.sin(startAngle)
    const x2 = cx + r * Math.cos(endAngle)
    const y2 = cy + r * Math.sin(endAngle)
    const largeArc = sweep > Math.PI ? 1 : 0
    const path =
      positives.length === 1
        ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
        : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`
    return {
      ...item,
      share,
      path,
      color: FIOLY_CHART_PALETTE[idx % FIOLY_CHART_PALETTE.length],
    }
  })

  return (
    <div className="vb-report-pie-layout">
      <svg
        className="vb-report-pie-svg"
        viewBox="0 0 240 240"
        role="img"
        aria-label={`${title} ${t('饼图', 'pie chart')}`}
      >
        {slices.map((slice, idx) => (
          <path key={`${slice.label}-${idx}`} d={slice.path} fill={slice.color} stroke="#FAFBFD" strokeWidth="2">
            <title>{`${slice.label}: ${formatNumber(slice.value, unit)} (${Math.round(slice.share * 100)}%)`}</title>
          </path>
        ))}
        <circle cx={cx} cy={cy} r="42" fill="#FAFBFD" />
        <text x={cx} y={cy + 4} textAnchor="middle" fontSize="13" fontWeight="500" fill="#1B2130">
          {formatNumber(total)}
        </text>
      </svg>
      <ul className="vb-report-legend">
        {slices.map((slice, idx) => (
          <li key={`${slice.label}-${idx}`} className="vb-report-legend-item">
            <span className="vb-report-legend-dot" style={{ background: slice.color }} aria-hidden="true" />
            <span className="vb-report-legend-label">{slice.label}</span>
            <span className="vb-report-legend-val">
              {formatNumber(slice.value, unit)} ({Math.round(slice.share * 100)}%)
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function ChartReportView({
  spec,
  columns,
  rows,
  nowMs,
  onRefresh,
  refreshing = false,
  onProposeFollowUp,
  onExport,
  onExportError,
  className,
}: ChartReportViewProps) {
  useLocale()
  const containerRef = useRef<HTMLElement>(null)
  const [exporting, setExporting] = useState<ArtifactExportFormat | null>(null)
  const [statusMessage, setStatusMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')

  const effectiveNow = nowMs ?? Date.now()
  const staleAfterMs = spec.staleAfterMs ?? DEFAULT_STALE_MS
  const isStale = effectiveNow - spec.asOfMs > staleAfterMs

  const { xField, yField } = useMemo(() => resolveFields(spec, columns), [spec, columns])
  const chartSeries = useMemo(
    () =>
      rows.slice(0, 24).map((row, idx) => ({
        label: String(row[xField] ?? `#${idx + 1}`),
        value: toNumber(row[yField]),
      })),
    [rows, xField, yField],
  )
  const metricItems = useMemo(() => deriveMetrics(spec, columns, rows), [spec, columns, rows])

  const indexedRows = useMemo(
    () => rows.map((row, idx) => ({ __rowKey: `row-${idx + 1}`, row })),
    [rows],
  )

  const tableColumns = useMemo<FiolyColumn<{ __rowKey: string; row: ChartTabularRow }>[]>(
    () =>
      columns.map((col) => ({
        id: col.name,
        label: col.label ?? col.name,
        sortable: true,
        sortValue: (entry) => {
          const val = entry.row[col.name]
          return typeof val === 'number' ? val : String(val ?? '')
        },
        render: (entry) => {
          const val = entry.row[col.name]
          return <span className="vb-report-cell">{val === null || val === undefined ? '—' : String(val)}</span>
        },
      })),
    [columns],
  )

  const watermarkText = useMemo(() => formatAsOfWatermark(spec.asOfMs, spec.timezone), [spec.asOfMs, spec.timezone])
  const citationText = useMemo(() => formatSourceCitation(spec.sourceCitation), [spec.sourceCitation])

  async function handleExport(format: ArtifactExportFormat) {
    setExporting(format)
    setErrorMessage('')
    setStatusMessage('')
    try {
      if (format === 'csv') {
        const csv = exportToSafeCsv(columns, rows, { includeBom: true })
        const filename = sanitizeFilename(spec.title, 'csv')
        if (onExport) onExport('csv', csv, filename)
        else triggerArtifactDownload(csv, filename, 'text/csv;charset=utf-8')
        setStatusMessage(t(`已导出 CSV：${filename}`, `Exported CSV: ${filename}`))
        return
      }
      if (format === 'html') {
        const html = exportToStaticHtml(spec, columns, rows)
        const filename = sanitizeFilename(spec.title, 'html')
        if (onExport) onExport('html', html, filename)
        else triggerArtifactDownload(html, filename, 'text/html;charset=utf-8')
        setStatusMessage(t(`已导出静态 HTML：${filename}`, `Exported static HTML: ${filename}`))
        return
      }
      if (format === 'png') {
        if (!containerRef.current) throw new Error(t('报表容器尚未挂载', 'Report container is not mounted.'))
        const { exportToPng } = await import('./exporters')
        const png = await exportToPng(containerRef.current)
        const filename = sanitizeFilename(spec.title, 'png')
        if (onExport) onExport('png', png.bytes, filename)
        else triggerArtifactDownload(png.bytes, filename, 'image/png')
        setStatusMessage(t(`已导出 PNG：${filename}`, `Exported PNG: ${filename}`))
        return
      }
      if (format === 'pdf') {
        const { exportToSelectablePdf } = await import('./exporters')
        const pdfBytes = await exportToSelectablePdf(
          { spec, columns, rows },
          { title: spec.title, date: new Date(spec.asOfMs), lang: 'zh-CN' },
        )
        const filename = sanitizeFilename(spec.title, 'pdf')
        if (onExport) onExport('pdf', pdfBytes, filename)
        else triggerArtifactDownload(pdfBytes, filename, 'application/pdf')
        setStatusMessage(t(`已导出可搜索 PDF：${filename}`, `Exported selectable PDF: ${filename}`))
        return
      }
      if (format === 'xlsx') {
        const { exportToXlsx } = await import('./exporters')
        const xlsxBytes = await exportToXlsx(spec, columns, rows)
        const filename = sanitizeFilename(spec.title, 'xlsx')
        if (onExport) onExport('xlsx', xlsxBytes, filename)
        else {
          triggerArtifactDownload(
            xlsxBytes,
            filename,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          )
        }
        setStatusMessage(t(`已导出 Excel：${filename}`, `Exported Excel: ${filename}`))
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      setErrorMessage(error.message)
      onExportError?.(error)
    } finally {
      setExporting(null)
    }
  }

  function handleProposeFollowUp() {
    const proposal = buildFollowUpProposal(spec, columns, rows)
    onProposeFollowUp?.(proposal)
    setStatusMessage(
      t(
        `已生成「${proposal.title}」命令提案，待 CommandGateway 审批（不直接写回业务库）。`,
        `Drafted command proposal "${proposal.title}" for CommandGateway review (no SQL write-back).`,
      ),
    )
  }

  return (
    <section
      ref={containerRef}
      className={`vb-report-card${className ? ` ${className}` : ''}`}
      aria-label={`${t('分析报表', 'Analytics report')}: ${spec.title}`}
    >
      <header className="vb-report-header">
        <div className="vb-report-title-block">
          <div className="vb-report-badges">
            <span className="as-pill" data-tone="leaf">
              <Sparkles size={13} aria-hidden="true" />
              {t('端侧本地执行 · Executed Locally on Device', 'Executed Locally on Device')}
            </span>
            <span className="as-pill">
              <Clock3 size={13} aria-hidden="true" />
              {t(`数据水位 ${watermarkText}`, `As of ${watermarkText}`)}
            </span>
            {isStale && (
              <span className="as-pill" data-tone="pollen" role="status">
                {t('快照可能已过期', 'Snapshot may be stale')}
              </span>
            )}
            {spec.truncated && (
              <span className="as-pill" data-tone="pollen" role="status">
                {t(`预览已截断（展示前 ${rows.length} 行）`, `Truncated preview (${rows.length} rows)`)}
              </span>
            )}
          </div>
          <h3 className="vb-report-title">{spec.title}</h3>
          {spec.subtitle && <p className="vb-report-subtitle">{spec.subtitle}</p>}
        </div>

        <div className="vb-report-actions">
          {onRefresh && (
            <Button
              type="button"
              className="as-btn-petal"
              disabled={refreshing}
              onClick={() => void onRefresh()}
            >
              <RefreshCw size={15} aria-hidden="true" />
              {refreshing ? t('刷新中…', 'Refreshing…') : t('刷新数据', 'Refresh')}
            </Button>
          )}

          <Menu
            onAction={(value) => {
              if (value === 'csv' || value === 'html' || value === 'png' || value === 'pdf' || value === 'xlsx') {
                void handleExport(value)
              }
            }}
          >
            <MenuTrigger
              className="as-btn-petal"
              disabled={exporting !== null}
              aria-label={t(`导出报表 ${spec.title}`, `Export report ${spec.title}`)}
            >
              <Download size={15} aria-hidden="true" />
              <span>{exporting ? t('导出中…', 'Exporting…') : t('导出报表', 'Export')}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </MenuTrigger>
            <MenuContent className="as-menu-content" align="end" sideOffset={6}>
              <MenuItem className="as-menu-item" value="csv">
                {t('导出 CSV（防公式注入）', 'Export CSV (formula-safe)')}
              </MenuItem>
              <MenuItem className="as-menu-item" value="xlsx">
                {t('导出 Excel (.xlsx)', 'Export Excel (.xlsx)')}
              </MenuItem>
              <MenuItem className="as-menu-item" value="html">
                {t('导出静态 HTML（零脚本）', 'Export Static HTML (zero-script)')}
              </MenuItem>
              <MenuItem className="as-menu-item" value="png">
                {t('导出 PNG 图片', 'Export PNG image')}
              </MenuItem>
              <MenuItem className="as-menu-item" value="pdf">
                {t('导出 PDF（中文可复制）', 'Export Selectable CJK PDF')}
              </MenuItem>
            </MenuContent>
          </Menu>

          <Button
            type="button"
            className="as-btn-primary"
            onClick={handleProposeFollowUp}
          >
            <ListPlus size={15} aria-hidden="true" />
            {t('发起跟进任务提案', 'Propose Follow-up Tasks')}
          </Button>
        </div>
      </header>

      {statusMessage && (
        <div className="as-status-banner" role="status">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="as-alert" role="alert">
          {errorMessage}
        </div>
      )}

      <div className="vb-report-body">
        {spec.kind === 'metric' && (
          <div className="vb-report-metric-grid">
            {metricItems.length === 0 ? (
              <p className="vb-report-empty">{t('暂无指标数据', 'No metric values returned.')}</p>
            ) : (
              metricItems.map((metric) => (
                <article key={metric.id} className="vb-report-metric-card" data-tone={metric.tone ?? 'sky'}>
                  <span className="vb-report-metric-label">{metric.label}</span>
                  <strong className="vb-report-metric-value">
                    {metric.formattedValue ?? (typeof metric.value === 'number' ? formatNumber(metric.value, metric.unit) : metric.value)}
                  </strong>
                  {metric.delta && <span className="vb-report-metric-delta">{metric.delta}</span>}
                </article>
              ))
            )}
          </div>
        )}

        {spec.kind === 'bar' &&
          (chartSeries.length > 0 ? (
            <BarChartSvg title={spec.title} data={chartSeries} unit={spec.unit} />
          ) : (
            <p className="vb-report-empty">{t('暂无可绘制的柱状图数据', 'No data rows available for bar chart.')}</p>
          ))}

        {spec.kind === 'line' &&
          (chartSeries.length > 0 ? (
            <LineChartSvg title={spec.title} data={chartSeries} unit={spec.unit} />
          ) : (
            <p className="vb-report-empty">{t('暂无可绘制的折线图数据', 'No data rows available for line chart.')}</p>
          ))}

        {spec.kind === 'pie' &&
          (chartSeries.length > 0 ? (
            <PieChartSvg title={spec.title} data={chartSeries} unit={spec.unit} />
          ) : (
            <p className="vb-report-empty">{t('暂无可绘制的饼图数据', 'No data rows available for pie chart.')}</p>
          ))}

        {spec.kind === 'table' && (
          <FiolyDataTable
            label={t(`报表数据表：${spec.title}`, `Report table: ${spec.title}`)}
            rows={indexedRows}
            columns={tableColumns}
            getRowId={(entry) => entry.__rowKey}
            getRowLabel={(entry) => {
              const first = columns[0]?.name
              return first ? String(entry.row[first] ?? entry.__rowKey) : entry.__rowKey
            }}
            getSearchText={(entry) => columns.map((col) => String(entry.row[col.name] ?? '')).join(' ')}
            multiple={false}
            rowHeight={52}
            viewportHeight={360}
            searchPlaceholder={t('筛选结果行…', 'Filter result rows…')}
            emptyMessage={t('查询返回 0 行结果', 'Query returned 0 rows.')}
          />
        )}
      </div>

      <footer className="vb-report-footer">
        {citationText && <span>{t(`引文来源：${citationText}`, `Source: ${citationText}`)}</span>}
        {spec.datasetRefs.length > 0 && (
          <span>
            {t('数据集：', 'Datasets: ')}
            {spec.datasetRefs.map((ref) => `${ref.tableName}${ref.snapshotVersion ? `@${ref.snapshotVersion}` : ''}`).join(', ')}
          </span>
        )}
        <span>{t(`结果摘要：${spec.resultDigest.slice(0, 12)}`, `Digest: ${spec.resultDigest.slice(0, 12)}`)}</span>
      </footer>
    </section>
  )
}
