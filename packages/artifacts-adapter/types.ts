export type ChartReportKind = 'table' | 'bar' | 'line' | 'pie' | 'metric'

export type ArtifactExportFormat = 'csv' | 'html' | 'png' | 'pdf' | 'xlsx'

export interface ChartMetricItem {
  id: string
  label: string
  value: number | string
  formattedValue?: string
  delta?: string
  unit?: string
  tone?: 'sky' | 'leaf' | 'pollen' | 'rose'
}

export interface ChartSourceCitation {
  label: string
  datasetId?: string
  relPath?: string
  heading?: string
  lineRange?: string
  page?: number
  snapshotVersion?: string
}

export interface ChartDatasetRef {
  datasetId: string
  tableName: string
  snapshotVersion?: string
  rowCount?: number
  asOfMs?: number
}

export interface ChartReportSpec {
  id?: string
  kind: ChartReportKind
  title: string
  subtitle?: string
  metrics?: readonly ChartMetricItem[]
  xField?: string
  yField?: string
  seriesField?: string
  unit?: string
  timezone: string
  asOfMs: number
  truncated: boolean
  sourceCitation?: string | ChartSourceCitation
  datasetRefs: readonly ChartDatasetRef[]
  sql: string
  resultDigest: string
  staleAfterMs?: number
  definitionNote?: string
}

export interface ChartTabularColumn {
  name: string
  label?: string
  type?: string
}

export type ChartTabularRow = Record<string, unknown>

export interface FollowUpCommandProposal {
  proposalId: string
  commandId: 'task.create' | 'member.follow_up' | 'business.command_proposal'
  title: string
  rationale: string
  sourceReportTitle: string
  sourceResultDigest: string
  asOfMs: number
  datasetRefs: readonly ChartDatasetRef[]
  suggestedItems: ReadonlyArray<{
    title: string
    summary: string
    entityRef?: string
  }>
}
