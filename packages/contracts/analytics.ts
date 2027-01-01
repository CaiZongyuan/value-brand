import { z } from 'zod'

// --- Authorized Analytics Datasets & Typed Artifacts Endpoints (ADR 0030) ---

export const ANALYTICS_ENDPOINTS = {
  describeDatasets: '/api/analytics/datasets/describe',
  prepareDataset: '/api/analytics/datasets/prepare',
  streamDataset: (datasetId: string) =>
    `/api/analytics/datasets/${encodeURIComponent(datasetId)}/stream`,
  artifacts: '/api/analytics/artifacts',
  artifactById: (id: string) => `/api/analytics/artifacts/${encodeURIComponent(id)}`,
} as const

export const ANALYTICS_DATASET_FORMAT = 'arrow-ipc-gzip' as const
export const ANALYTICS_ARROW_STREAM_MIME = 'application/vnd.apache.arrow.stream' as const

// --- Dataset Schema & Prepare / Describe Contracts ---

export const analyticsArrowTypeSchema = z.enum([
  'Int64',
  'Float64',
  'Utf8',
  'Boolean',
  'Date32',
])
export type AnalyticsArrowType = z.infer<typeof analyticsArrowTypeSchema>

export const analyticsAclMaskSchema = z.enum(['full', 'staff_masked'])
export type AnalyticsAclMask = z.infer<typeof analyticsAclMaskSchema>

export const datasetColumnDescriptorSchema = z.strictObject({
  name: z.string(),
  arrowType: analyticsArrowTypeSchema,
  nullable: z.boolean(),
  masked: z.boolean(),
})
export type DatasetColumnDescriptor = z.infer<typeof datasetColumnDescriptorSchema>

export const datasetTableDescriptorSchema = z.strictObject({
  table: z.string(),
  label: z.string(),
  kind: z.enum(['core', 'dynamic']),
  aclMask: analyticsAclMaskSchema,
  defaultRowCap: z.number().int().positive(),
  maxRowCap: z.number().int().positive(),
  columns: z.array(datasetColumnDescriptorSchema),
})
export type DatasetTableDescriptor = z.infer<typeof datasetTableDescriptorSchema>

export const describeDatasetsResponseSchema = z.strictObject({
  aclMask: analyticsAclMaskSchema,
  format: z.literal(ANALYTICS_DATASET_FORMAT),
  keysetChunkSize: z.number().int().positive(),
  defaultRowCap: z.number().int().positive(),
  maxRowCap: z.number().int().positive(),
  tables: z.array(datasetTableDescriptorSchema),
})
export type DescribeDatasetsResponse = z.infer<typeof describeDatasetsResponseSchema>

export const datasetFilterOpSchema = z.enum([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'in',
  'is_null',
  'is_not_null',
])
export type DatasetFilterOp = z.infer<typeof datasetFilterOpSchema>

export const datasetFilterSchema = z.strictObject({
  column: z.string().min(1),
  op: datasetFilterOpSchema,
  value: z.unknown().optional(),
})
export type DatasetFilter = z.infer<typeof datasetFilterSchema>

export const prepareDatasetRequestSchema = z.strictObject({
  table: z.string().min(1),
  columns: z.array(z.string().min(1)).optional(),
  filters: z.array(datasetFilterSchema).optional(),
  limit: z.number().int().min(1).max(100_000).optional(),
  spaceId: z.string().optional(),
  ttlSeconds: z.number().int().min(1).max(86_400).optional(),
})
export type PrepareDatasetRequest = z.infer<typeof prepareDatasetRequestSchema>

export const datasetManifestSchema = z.strictObject({
  datasetId: z.string(),
  table: z.string(),
  spaceId: z.string(),
  asOfMs: z.number().int(),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  schema: z.array(datasetColumnDescriptorSchema),
  digest: z.string(),
  format: z.literal(ANALYTICS_DATASET_FORMAT),
  byteSize: z.number().int().nonnegative(),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
  streamUrl: z.string(),
})
export type DatasetManifest = z.infer<typeof datasetManifestSchema>

// --- Typed ChartReportSpec & Analytics Artifact Contracts ---

export const chartReportKindSchema = z.enum(['table', 'bar', 'line', 'pie', 'metric'])
export type ChartReportKind = z.infer<typeof chartReportKindSchema>

export const chartReportSpecSchema = z
  .object({
    kind: chartReportKindSchema,
    title: z.string().optional(),
    subtitle: z.string().optional(),
    x: z.string().optional(),
    y: z.union([z.string(), z.array(z.string())]).optional(),
    timezone: z.string().optional(),
    unit: z.string().optional(),
  })
  .passthrough()
export type ChartReportSpec = z.infer<typeof chartReportSpecSchema>

export const analyticsArtifactScopeSchema = z.enum(['private', 'space', 'enterprise'])
export type AnalyticsArtifactScope = z.infer<typeof analyticsArtifactScopeSchema>

export const analyticsArtifactSchema = z.strictObject({
  artifactId: z.string(),
  revision: z.number().int().positive(),
  actorId: z.string(),
  scopeKind: analyticsArtifactScopeSchema,
  scopeId: z.string(),
  title: z.string(),
  spec: z.record(z.string(), z.unknown()),
  datasetRefs: z.array(z.unknown()),
  sql: z.string(),
  params: z.record(z.string(), z.unknown()),
  resultDigest: z.string(),
  asOfMs: z.number().int(),
  latestMutationMs: z.number().int(),
  stale: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type AnalyticsArtifact = z.infer<typeof analyticsArtifactSchema>

export const saveAnalyticsArtifactRequestSchema = z.strictObject({
  artifactId: z.string().optional(),
  scopeKind: analyticsArtifactScopeSchema.optional(),
  scopeId: z.string().optional(),
  title: z.string().min(1).max(200),
  spec: z.record(z.string(), z.unknown()),
  datasetRefs: z.array(z.unknown()).optional(),
  sql: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  resultDigest: z.string().optional(),
  asOfMs: z.number().int().optional(),
})
export type SaveAnalyticsArtifactRequest = z.infer<typeof saveAnalyticsArtifactRequestSchema>
