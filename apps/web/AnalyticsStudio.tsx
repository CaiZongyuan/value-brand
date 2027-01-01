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

export interface InjectedAnalyticsQuery {
  sql: string
  chartKind?: ChartReportKind
  title?: string
  nonce: number
}

export interface AnalyticsStudioProps {
  datasets: readonly AnalyticsDatasetOption[]
  sqlClient?: AnalyticsSqlExecutor
  extensionRepoUrl?: string
  initialSql?: string
  initialChartKind?: ChartReportKind
  injectedQuery?: InjectedAnalyticsQuery | null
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

const QUICK_ANALYTICS_TEMPLATES: ReadonlyArray<{
  id: string
  zh: string
  en: string
  chartKind: ChartReportKind
  sql: string
}> = [
  {
    id: 'member-tiers',
    zh: '各等级会员分布 (饼图)',
    en: 'Members by Tier (Pie)',
    chartKind: 'pie',
    sql: 'SELECT tier, COUNT(*) AS member_count\nFROM business_members\nGROUP BY tier\nORDER BY member_count DESC',
  },
  {
    id: 'service-revenue',
    zh: '五大服务预约与预估营收 (柱状图)',
    en: 'Service Bookings & Est. Revenue (Bar)',
    chartKind: 'bar',
    sql: "SELECT s.name AS service_name,\n       COUNT(a.appointment_id) AS bookings,\n       ROUND(SUM(s.price_cents * a.seats_booked) / 100.0, 2) AS est_revenue_cny\nFROM business_services s\nLEFT JOIN business_appointments a\n  ON a.service_id = s.service_id AND a.status != 'cancelled'\nGROUP BY s.name\nORDER BY est_revenue_cny DESC",
  },
  {
    id: 'coach-workload',
    zh: '教练近期排班负载 (表)',
    en: 'Coach Schedule Load (Table)',
    chartKind: 'table',
    sql: "SELECT e.name AS coach_name,\n       e.role,\n       COUNT(a.appointment_id) AS scheduled_sessions,\n       COALESCE(SUM(a.seats_booked), 0) AS total_seats\nFROM business_employees e\nLEFT JOIN business_appointments a\n  ON a.coach_employee_id = e.employee_id AND a.status = 'scheduled'\nGROUP BY e.name, e.role\nORDER BY scheduled_sessions DESC",
  },
  {
    id: 'unbound-members',
    zh: '未绑定账号会员清单 (表)',
    en: 'Unbound Members List (Table)',
    chartKind: 'table',
    sql: 'SELECT member_id, name, tier, status, phone, notes\nFROM business_members\nWHERE account_id IS NULL\nORDER BY tier, name',
  },
]

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findReferencedDatasets(
  queryText: string,
  datasets: readonly AnalyticsDatasetOption[],
  fallback?: AnalyticsDatasetOption,
): AnalyticsDatasetOption[] {
  const matched = datasets.filter((ds) =>
    new RegExp(`\\b${escapeRegExp(ds.tableName)}\\b`, 'i').test(queryText),
  )
  if (matched.length > 0) return matched
  return fallback ? [fallback] : []
}

const EMPTY_SAVED_ARTIFACTS: readonly SavedAnalyticsArtifact[] = []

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
  injectedQuery = null,
  savedArtifacts = EMPTY_SAVED_ARTIFACTS,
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

  const [savedList, setSavedList] = useState<SavedAnalyticsArtifact[]>(() => [...savedArtifacts])
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const lastInjectedNonceRef = useRef<number | null>(null)

  useEffect(() => {
    if (savedArtifacts !== EMPTY_SAVED_ARTIFACTS) {
      setSavedList([...savedArtifacts])
    }
  }, [savedArtifacts])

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
    async (
      queryText: string,
      overrides?: { chartKindOverride?: ChartReportKind; titleOverride?: string },
    ) => {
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
        const referencedDatasets = findReferencedDatasets(trimmed, datasets, activeDataset)
        await Promise.all(
          referencedDatasets.map((dataset) => ensureDatasetRegistered(dataset, client)),
        )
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
        const primaryDataset = referencedDatasets[0] ?? activeDataset
        const asOfMs = primaryDataset?.asOfMs ?? (nowMs ?? Date.now())
        const effectiveKind = overrides?.chartKindOverride ?? chartKind
        const reportTitle =
          overrides?.titleOverride ||
          (primaryDataset
            ? t(`${primaryDataset.label} · 分析报表`, `${primaryDataset.label} · Report`)
            : t('本地 SQL 分析报表', 'Local SQL Report'))

        const spec: ChartReportSpec = {
          kind: effectiveKind,
          title: reportTitle,
          subtitle: t(
            `共 ${result.rowCount} 行 · 本地耗时 ${result.elapsedMs} ms`,
            `${result.rowCount} rows · ${result.elapsedMs} ms locally`,
          ),
          timezone,
          asOfMs,
          truncated: result.truncated,
          sourceCitation: primaryDataset
            ? {
                label: primaryDataset.label,
                datasetId: primaryDataset.datasetId,
                snapshotVersion: primaryDataset.snapshotVersion,
              }
            : undefined,
          datasetRefs: referencedDatasets.map((ds) => ({
            datasetId: ds.datasetId,
            tableName: ds.tableName,
            snapshotVersion: ds.snapshotVersion,
            rowCount: ds.rowCount,
            asOfMs: ds.asOfMs,
          })),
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

  useEffect(() => {
    if (!injectedQuery || datasets.length === 0) return
    if (lastInjectedNonceRef.current === injectedQuery.nonce) return
    lastInjectedNonceRef.current = injectedQuery.nonce
    const nextKind = injectedQuery.chartKind ?? 'table'
    setSql(injectedQuery.sql)
    setChartKind(nextKind)
    void executeSql(injectedQuery.sql, {
      chartKindOverride: nextKind,
      titleOverride: injectedQuery.title,
    })
  }, [datasets.length, executeSql, injectedQuery])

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

            <div className="kc-filter-chips" role="group" aria-label={t('快捷分析模板', 'Quick analysis templates')}>
              <span className="as-pill" data-tone="sky">{t('快捷分析模板', 'Quick Templates')}</span>
              {QUICK_ANALYTICS_TEMPLATES.map((tpl) => {
                const label = t(tpl.zh, tpl.en)
                return (
                  <Button
                    key={tpl.id}
                    type="button"
                    className="kc-chip"
                    disabled={running}
                    aria-label={`${t('快捷分析模板：', 'Quick analysis template: ')}${label}`}
                    onClick={() => {
                      setSql(tpl.sql)
                      setChartKind(tpl.chartKind)
                      void executeSql(tpl.sql, {
                        chartKindOverride: tpl.chartKind,
                        titleOverride: label,
                      })
                    }}
                  >
                    {label}
                  </Button>
                )
              })}
            </div>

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
