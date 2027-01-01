'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import { Textarea } from '@ui-sdk/react/textarea'
import {
  createBootLockedDuckDbClient,
  type LocalSqlQueryResult,
  type RunQueryOptions,
} from '../../packages/analytics-client'
import {
  ChartReportView,
  computeResultDigest,
  type ArtifactExportFormat,
  type ChartReportKind,
  type ChartReportSpec,
  type ChartTabularColumn,
  type ChartTabularRow,
  type FollowUpCommandProposal,
} from '../../packages/artifacts-adapter'
import { t, useLocale } from '../../packages/ui/i18n'
import { Check, ChevronDown, FileText, Plus, Sparkles, Square } from '../../packages/ui/icons'
import './analytics-studio.css'

export interface AnalyticsDatasetOption {
  datasetId: string
  tableName: string
  label: string
  description?: string
  rowCount: number
  asOfMs: number
  snapshotVersion: string
  columns: ReadonlyArray<{ name: string; type: string }>
  arrowIpcBytes?: Uint8Array
  loadArrowIpc?: () => Promise<Uint8Array>
}

export interface SavedAnalyticsArtifact {
  id: string
  savedAtMs: number
  spec: ChartReportSpec
  columns: readonly ChartTabularColumn[]
  rows: readonly ChartTabularRow[]
}

export interface AnalyticsSqlExecutor {
  registerArrowIpcTable(tableName: string, ipcBytes: Uint8Array): Promise<void>
  runQuery(sql: string, options?: RunQueryOptions): Promise<LocalSqlQueryResult>
  dispose(): void
}

export interface AnalyticsStudioProps {
  datasets: readonly AnalyticsDatasetOption[]
  sqlClient?: AnalyticsSqlExecutor
  extensionRepoUrl?: string
  initialSql?: string
  initialChartKind?: ChartReportKind
  savedArtifacts?: readonly SavedAnalyticsArtifact[]
  timezone?: string
  nowMs?: number
  onSaveArtifact?: (artifact: SavedAnalyticsArtifact) => void | Promise<void>
  onProposeFollowUp?: (proposal: FollowUpCommandProposal) => void
  onExportArtifact?: (format: ArtifactExportFormat, payload: Uint8Array | string, filename: string) => void
  className?: string
}

const CHART_KINDS: ReadonlyArray<{ value: ChartReportKind; zh: string; en: string }> = [
  { value: 'table', zh: '数据表 (Table)', en: 'Table' },
  { value: 'bar', zh: '柱状图 (Bar)', en: 'Bar Chart' },
  { value: 'line', zh: '折线图 (Line)', en: 'Line Chart' },
  { value: 'pie', zh: '饼图 (Pie)', en: 'Pie Chart' },
  { value: 'metric', zh: '指标卡 (Metric)', en: 'Metric Cards' },
]

function buildDefaultSql(dataset?: AnalyticsDatasetOption): string {
  if (!dataset) return 'SELECT 1 AS ok'
  return `SELECT *\nFROM ${dataset.tableName}\nLIMIT 100`
}

export function AnalyticsStudio({
  datasets,
  sqlClient,
  extensionRepoUrl = '/assets/duckdb/extensions',
  initialSql,
  initialChartKind = 'table',
  savedArtifacts: initialSaved = [],
  timezone = 'Asia/Shanghai',
  nowMs,
  onSaveArtifact,
  onProposeFollowUp,
  onExportArtifact,
  className,
}: AnalyticsStudioProps) {
  useLocale()

  const ownedClientRef = useRef<AnalyticsSqlExecutor | null>(null)
  const getClient = useCallback((): AnalyticsSqlExecutor => {
    if (sqlClient) return sqlClient
    if (!ownedClientRef.current) {
      ownedClientRef.current = createBootLockedDuckDbClient({ extensionRepoUrl })
    }
    return ownedClientRef.current
  }, [sqlClient, extensionRepoUrl])

  const registeredRef = useRef(new Set<string>())
  const abortRef = useRef<AbortController | null>(null)

  const [selectedDatasetId, setSelectedDatasetId] = useState<string>(datasets[0]?.datasetId ?? '')
  const activeDataset = useMemo(
    () => datasets.find((d) => d.datasetId === selectedDatasetId) ?? datasets[0],
    [datasets, selectedDatasetId],
  )

  const [sql, setSql] = useState<string>(() => initialSql ?? buildDefaultSql(datasets[0]))
  const [chartKind, setChartKind] = useState<ChartReportKind>(initialChartKind)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [lastElapsedMs, setLastElapsedMs] = useState<number | null>(null)

  const [activeReport, setActiveReport] = useState<{
    spec: ChartReportSpec
    columns: readonly ChartTabularColumn[]
    rows: readonly ChartTabularRow[]
  } | null>(null)

  const [savedList, setSavedList] = useState<SavedAnalyticsArtifact[]>(() => [...initialSaved])
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      ownedClientRef.current?.dispose()
      ownedClientRef.current = null
    }
  }, [])

  const datasetItems = useMemo(
    () => datasets.map((d) => ({ value: d.datasetId, label: `${d.label} (${d.tableName})` })),
    [datasets],
  )

  const chartKindItems = useMemo(
    () => CHART_KINDS.map((item) => ({ value: item.value, label: t(item.zh, item.en) })),
    [],
  )

  const ensureDatasetRegistered = useCallback(
    async (dataset: AnalyticsDatasetOption, client: AnalyticsSqlExecutor) => {
      const cacheKey = `${dataset.tableName}@${dataset.snapshotVersion}`
      if (registeredRef.current.has(cacheKey)) return
      const bytes = dataset.arrowIpcBytes ?? (dataset.loadArrowIpc ? await dataset.loadArrowIpc() : undefined)
      if (bytes) {
        await client.registerArrowIpcTable(dataset.tableName, bytes)
      }
      registeredRef.current.add(cacheKey)
    },
    [],
  )

  const executeSql = useCallback(
    async (queryText: string) => {
      const trimmed = queryText.trim()
      if (!trimmed) {
        setError(t('请输入只读 SELECT 查询语句。', 'Enter a read-only SELECT SQL query.'))
        return
      }

      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setRunning(true)
      setError('')

      try {
        const client = getClient()
        if (activeDataset) {
          await ensureDatasetRegistered(activeDataset, client)
        }
        const allowedTables = datasets.map((d) => d.tableName)
        const result = await client.runQuery(trimmed, {
          signal: controller.signal,
          allowedTables,
        })
        const columns: ChartTabularColumn[] = result.columns.map((col) => ({
          name: col.name,
          label: col.name,
          type: col.type,
        }))
        const digest = await computeResultDigest(columns, result.rows)
        const asOfMs = activeDataset?.asOfMs ?? (nowMs ?? Date.now())
        const reportTitle = activeDataset
          ? t(`${activeDataset.label} · 分析报表`, `${activeDataset.label} · Report`)
          : t('本地 SQL 分析报表', 'Local SQL Report')

        const spec: ChartReportSpec = {
          kind: chartKind,
          title: reportTitle,
          subtitle: t(
            `共 ${result.rowCount} 行 · 本地耗时 ${result.elapsedMs} ms`,
            `${result.rowCount} rows · ${result.elapsedMs} ms locally`,
          ),
          timezone,
          asOfMs,
          truncated: result.truncated,
          sourceCitation: activeDataset
            ? {
                label: activeDataset.label,
                datasetId: activeDataset.datasetId,
                snapshotVersion: activeDataset.snapshotVersion,
              }
            : undefined,
          datasetRefs: activeDataset
            ? [
                {
                  datasetId: activeDataset.datasetId,
                  tableName: activeDataset.tableName,
                  snapshotVersion: activeDataset.snapshotVersion,
                  rowCount: activeDataset.rowCount,
                  asOfMs: activeDataset.asOfMs,
                },
              ]
            : [],
          sql: trimmed,
          resultDigest: digest,
        }

        setLastElapsedMs(result.elapsedMs)
        setSelectedArtifactId(null)
        setActiveReport({ spec, columns, rows: result.rows })
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
        }
        setRunning(false)
      }
    },
    [activeDataset, chartKind, datasets, ensureDatasetRegistered, getClient, nowMs, timezone],
  )

  function handleDatasetChange(nextId: string | null) {
    if (!nextId) return
    setSelectedDatasetId(nextId)
    const nextDs = datasets.find((d) => d.datasetId === nextId)
    if (nextDs) {
      setSql(buildDefaultSql(nextDs))
    }
  }

  function handleChartKindChange(nextKind: string | null) {
    if (!nextKind) return
    const kind = nextKind as ChartReportKind
    setChartKind(kind)
    setActiveReport((prev) => (prev ? { ...prev, spec: { ...prev.spec, kind } } : prev))
  }

  function handleCancel() {
    abortRef.current?.abort()
  }

  async function handleSaveArtifact() {
    if (!activeReport) return
    const saved: SavedAnalyticsArtifact = {
      id: `art-${activeReport.spec.resultDigest.slice(0, 8)}-${Date.now()}`,
      savedAtMs: nowMs ?? Date.now(),
      spec: { ...activeReport.spec, kind: chartKind },
      columns: activeReport.columns,
      rows: activeReport.rows,
    }
    setSavedList((prev) => [saved, ...prev])
    setSelectedArtifactId(saved.id)
    await onSaveArtifact?.(saved)
  }

  function handleLoadArtifact(artifact: SavedAnalyticsArtifact) {
    setSelectedArtifactId(artifact.id)
    setSql(artifact.spec.sql)
    setChartKind(artifact.spec.kind)
    setActiveReport({
      spec: artifact.spec,
      columns: artifact.columns,
      rows: artifact.rows,
    })
    setError('')
  }

  return (
    <div className={`as-shell${className ? ` ${className}` : ''}`} data-testid="analytics-studio">
      <header className="as-header">
        <div className="as-header-copy">
          <h2>{t('经营分析工作台', 'Analytics Studio')}</h2>
          <p>
            {t(
              '基于启动锁定 DuckDB-Wasm 与 AST 安全门的端侧只读 SQL 分析，无需 AI 即可独立运行与导出。',
              'Boot-locked local DuckDB-Wasm analytics with AST gating; works 100% manually without AI.',
            )}
          </p>
        </div>
        <div className="as-header-badges">
          <span className="as-pill" data-tone="leaf">
            <Sparkles size={13} aria-hidden="true" />
            {t('Local DuckDB-Wasm · 0 raw rows sent to LLM', 'Local DuckDB-Wasm · 0 raw rows sent to LLM')}
          </span>
          {lastElapsedMs !== null && (
            <span className="as-pill" data-tone="sky">
              {t(`最近查询 ${lastElapsedMs} ms`, `Last run ${lastElapsedMs} ms`)}
            </span>
          )}
        </div>
      </header>

      <div className="as-layout">
        <div className="as-main-col">
          <section className="as-card" aria-label={t('SQL 查询编排区', 'SQL query workspace')}>
            <div className="as-controls-row">
              <Field className="as-field">
                <FieldLabel>{t('授权数据集快照', 'Authorized Dataset')}</FieldLabel>
                <Select
                  items={datasetItems}
                  value={activeDataset?.datasetId ?? null}
                  onValueChange={handleDatasetChange}
                  placeholder={t('选择数据集', 'Select dataset')}
                >
                  <SelectTrigger className="as-select-trigger">
                    <SelectValue />
                    <ChevronDown size={15} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="as-select-content">
                    {datasets.map((dataset) => (
                      <SelectItem
                        key={dataset.datasetId}
                        value={dataset.datasetId}
                        className="as-select-item"
                      >
                        <span>{`${dataset.label} (${dataset.tableName})`}</span>
                        <SelectItemIndicator>
                          <Check size={14} aria-hidden="true" />
                        </SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field className="as-field">
                <FieldLabel>{t('视图形态', 'Chart Type')}</FieldLabel>
                <Select
                  items={chartKindItems}
                  value={chartKind}
                  onValueChange={handleChartKindChange}
                >
                  <SelectTrigger className="as-select-trigger">
                    <SelectValue />
                    <ChevronDown size={15} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="as-select-content">
                    {CHART_KINDS.map((item) => (
                      <SelectItem key={item.value} value={item.value} className="as-select-item">
                        <span>{t(item.zh, item.en)}</span>
                        <SelectItemIndicator>
                          <Check size={14} aria-hidden="true" />
                        </SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            {activeDataset && (
              <div className="as-schema-strip" aria-label={t('当前表字段结构', 'Active dataset schema')}>
                <span className="as-pill" data-tone="sky">
                  {`${activeDataset.tableName} · ${activeDataset.rowCount} ${t('行', 'rows')} · ${activeDataset.snapshotVersion}`}
                </span>
                {activeDataset.columns.map((col) => (
                  <span key={col.name} className="as-schema-chip">
                    {col.name}: {col.type}
                  </span>
                ))}
              </div>
            )}

            <Field className="as-field">
              <FieldLabel>{t('SQL 查询语句', 'SQL Query')}</FieldLabel>
              <Textarea
                className="as-sql-textarea"
                value={sql}
                onValueChange={setSql}
                rows={5}
                spellCheck={false}
                placeholder={t('输入只读 SELECT 查询…', 'Write a read-only SELECT query…')}
              />
            </Field>

            <div className="as-editor-actions">
              <div className="as-editor-btn-group">
                <Button
                  type="button"
                  className="as-btn-dew air-dew"
                  disabled={running}
                  onClick={() => void executeSql(sql)}
                >
                  {running ? t('本地计算中…', 'Running locally…') : t('运行本地查询', 'Run SQL')}
                </Button>

                {running && (
                  <Button
                    type="button"
                    className="as-btn-danger"
                    onClick={handleCancel}
                  >
                    <Square size={14} aria-hidden="true" />
                    {t('强终止取消', 'Cancel Query')}
                  </Button>
                )}

                {activeReport && (
                  <Button
                    type="button"
                    className="as-btn-petal"
                    onClick={() => void handleSaveArtifact()}
                  >
                    <Plus size={15} aria-hidden="true" />
                    {t('保存为分析制品', 'Save Artifact')}
                  </Button>
                )}
              </div>

              <span className="as-pill">
                {t('只读 AST 门控 · 默认预览上限 1,000 行', 'Read-only AST gate · 1,000-row cap')}
              </span>
            </div>

            {error && (
              <div className="as-alert" role="alert">
                {error}
              </div>
            )}
          </section>

          {activeReport ? (
            <ChartReportView
              spec={activeReport.spec}
              columns={activeReport.columns}
              rows={activeReport.rows}
              nowMs={nowMs}
              refreshing={running}
              onRefresh={() => executeSql(activeReport.spec.sql)}
              onProposeFollowUp={onProposeFollowUp}
              onExport={onExportArtifact}
            />
          ) : (
            <section className="as-card">
              <p className="vb-report-empty">
                {t(
                  '选择数据集并点击「运行本地查询」，在设备端即时生成可交互、可导出的类型化分析报表。',
                  'Select a dataset and run SQL locally to generate a typed interactive report.',
                )}
              </p>
            </section>
          )}
        </div>

        <aside className="as-sidebar" aria-label={t('已保存分析制品', 'Saved artifacts')}>
          <section className="as-card">
            <div className="vb-report-header">
              <h3 className="vb-report-title">{t('已保存制品', 'Saved Artifacts')}</h3>
              <span className="as-pill">{savedList.length}</span>
            </div>
            {savedList.length === 0 ? (
              <p className="vb-report-empty">
                {t('暂无已保存的分析制品', 'No saved artifacts yet.')}
              </p>
            ) : (
              <ul className="as-saved-list">
                {savedList.map((artifact) => {
                  const isActive = selectedArtifactId === artifact.id
                  return (
                    <li key={artifact.id}>
                      <Button
                        type="button"
                        className="as-saved-item"
                        data-active={isActive ? '' : undefined}
                        aria-label={`${t('加载制品', 'Load artifact')} ${artifact.spec.title}`}
                        onClick={() => handleLoadArtifact(artifact)}
                      >
                        <span className="as-saved-title">
                          <FileText size={14} aria-hidden="true" /> {artifact.spec.title}
                        </span>
                        <span className="as-saved-meta">
                          {`${artifact.spec.kind.toUpperCase()} · ${artifact.rows.length} ${t('行', 'rows')} · ${artifact.spec.resultDigest.slice(0, 8)}`}
                        </span>
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}
