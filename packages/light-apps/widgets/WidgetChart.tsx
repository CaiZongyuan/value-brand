import type { CSSProperties } from 'react'
import { t } from '../../ui/i18n.ts'
import type { Chart } from './markup.ts'

type Point = { key: string; label: string; value: number }
type Props = { chart: Chart; data: unknown; style?: CSSProperties; 'data-ui'?: string; 'data-tone'?: string }

function readSeries(data: unknown, kind: Chart['kind']) {
  if (!Array.isArray(data) || data.length > 32) return
  const points: Point[] = []
  const occurrences = new Map<string, number>()
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, 'label') || !Object.hasOwn(item, 'value')) return
    const { label, value } = item
    if (typeof label !== 'string' || label.length > 64 || !label.trim()) return
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || (kind === 'donut' && value < 0)) return
    const occurrence = occurrences.get(label) ?? 0
    occurrences.set(label, occurrence + 1)
    points.push({ key: label + ':' + occurrence, label, value })
  }
  return points
}

function Donut({ points }: { points: Point[] }) {
  const total = points.reduce((sum, point) => sum + point.value, 0)
  let offset = 0
  const arcs = points.map(point => {
    const length = total ? point.value / total * 100 : 0
    const start = offset
    offset += length
    return <circle key={point.key} r="44" pathLength="100" strokeDasharray={length + ' 100'} strokeDashoffset={-start} />
  })
  return <svg aria-hidden="true" viewBox="-54 -54 108 108" fill="none" strokeWidth="16">
    <circle r="44" stroke="var(--wash)" />
    <g transform="rotate(-90)" stroke="currentColor">{arcs}</g>
  </svg>
}

function Trend({ points, min, range }: { points: Point[]; min: number; range: number }) {
  const coordinates = points.map(({ key, value }, index) => ({
    key,
    x: points.length === 1 ? 150 : 6 + index / (points.length - 1) * 288,
    y: 110 - (value - min) / range * 100,
  }))
  const baseline = 110 + min / range * 100
  const line = coordinates.map(({ x, y }) => x + ',' + y).join(' ')
  return <svg aria-hidden="true" viewBox="0 0 300 120" preserveAspectRatio="none" stroke="currentColor" fill="none">
    <path d="M6 10H294 M6 60H294 M6 110H294" strokeDasharray="3 4" opacity=".18" />
    <line x1="6" x2="294" y1={baseline} y2={baseline} opacity=".35" />
    {points.length > 1 && <>
      <polygon points={'6,' + baseline + ' ' + line + ' 294,' + baseline} fill="currentColor" fillOpacity=".09" stroke="none" />
      <polyline points={line} strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </>}
    {coordinates.map(({ key, x, y }) => <line key={key} x1={x} x2={x} y1={y} y2={y}
      strokeLinecap="round" strokeWidth="6" vectorEffect="non-scaling-stroke" />)}
  </svg>
}

function Plot({ points, kind }: { points: Point[]; kind: Chart['kind'] }) {
  const values = points.map(point => point.value)
  const min = Math.min(0, ...values)
  const range = Math.max(0, ...values) - min || 1
  const zero = -min / range * 100
  return <div className="fioly-plot">
    {kind === 'donut' && <Donut points={points} />}
    {kind === 'line' && <Trend points={points} min={min} range={range} />}
    <dl>{points.map(({ key, label, value }) => <div key={key}>
      <dt>{label}</dt><dd>{value}</dd>
      {kind === 'bar' && <dd aria-hidden="true">
        <svg aria-hidden="true" viewBox="0 0 100 8" preserveAspectRatio="none" fill="currentColor">
          <rect x={(Math.min(0, value) - min) / range * 100} width={Math.abs(value) / range * 100} height="8" rx="1" />
          {zero > 0 && zero < 100 && <line x1={zero} x2={zero} y2="8" stroke="var(--fg)" vectorEffect="non-scaling-stroke" />}
        </svg>
      </dd>}
    </div>)}</dl>
  </div>
}

export function WidgetChart({ chart, data, ...appearance }: Props) {
  const { kind, label } = chart
  const points = readSeries(data, kind)
  const empty = data == null || points?.length === 0
  return <figure {...appearance} data-chart={kind} aria-label={label}>
    <figcaption>{label}</figcaption>
    {points?.length ? <Plot points={points} kind={kind} /> : <p data-ui="muted">
      {empty ? t('暂无数据', 'No data yet') : t('图表数据不符合要求', 'Invalid chart data')}
    </p>}
  </figure>
}
