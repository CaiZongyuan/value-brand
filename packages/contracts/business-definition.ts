import { z } from 'zod'

// --- Dynamic Business Definition Command Identifiers (Phase 2A) ---

export const businessDefinitionCommandIdSchema = z.enum([
  'definition.get',
  'definition.plan',
  'definition.apply',
  'definition.rollback_plan',
  'definition.rollback',
  'definition.hard_purge',
  'template.upgrade_plan',
  'template.upgrade_apply',
  'template.export',
  'record.create',
  'record.update',
  'record.get',
  'record.query',
  'record.archive',
  'rule.list',
  'rule.create',
  'rule.enable',
  'rule.disable',
  'rule.runs',
])
export type BusinessDefinitionCommandId = z.infer<typeof businessDefinitionCommandIdSchema>

// --- Schema Metadata: Objects, Fields & Views (ADR 0027) ---

export const MAX_INDEXED_FIELDS_PER_OBJECT = 8
export const MAX_FILTER_AST_DEPTH = 4
export const MAX_RULE_CAUSAL_DEPTH = 3

export const localizedLabelSchema = z.strictObject({
  zhCN: z.string(),
  en: z.string().default(''),
})
export type LocalizedLabel = z.infer<typeof localizedLabelSchema>

export const objectStorageSchema = z.enum(['dataspace_collection', 'fixed_core'])
export type ObjectStorage = z.infer<typeof objectStorageSchema>

export const subjectScopeSchema = z.enum(['none', 'member', 'employee', 'team'])
export type SubjectScope = z.infer<typeof subjectScopeSchema>

export const definitionOriginSchema = z.enum(['template', 'custom'])
export type DefinitionOrigin = z.infer<typeof definitionOriginSchema>

export const definitionStatusSchema = z.enum(['active', 'archived'])
export type DefinitionStatus = z.infer<typeof definitionStatusSchema>

export const dynamicFieldTypeSchema = z.enum([
  'string',
  'text',
  'boolean',
  'integer',
  'decimal',
  'date',
  'datetime',
  'enum',
  'relation',
  'fileRef',
])
export type DynamicFieldType = z.infer<typeof dynamicFieldTypeSchema>

export const relationOnDeleteSchema = z.enum(['restrict', 'nullify', 'cascade_archive'])
export type RelationOnDelete = z.infer<typeof relationOnDeleteSchema>

export const fieldDefSchema = z.strictObject({
  universalId: z.string().min(1).max(160),
  id: z.string().min(1).max(64),
  label: localizedLabelSchema,
  type: dynamicFieldTypeSchema,
  required: z.boolean().default(false),
  indexed: z.boolean().default(false),
  options: z.array(z.string().min(1)).optional(),
  targetObject: z.string().min(1).optional(),
  onDelete: relationOnDeleteSchema.optional(),
  origin: definitionOriginSchema.default('custom'),
  status: definitionStatusSchema.default('active'),
  archivedAt: z.number().int().optional(),
})
export type FieldDef = z.infer<typeof fieldDefSchema>

export const viewKindSchema = z.enum(['table', 'cards', 'board'])
export type ViewKind = z.infer<typeof viewKindSchema>

export const viewScopeSchema = z.enum(['enterprise', 'personal'])
export type ViewScope = z.infer<typeof viewScopeSchema>

export const viewSortSchema = z.strictObject({
  field: z.string().min(1),
  direction: z.enum(['asc', 'desc']).default('desc'),
})
export type ViewSort = z.infer<typeof viewSortSchema>

export const viewDefSchema = z.strictObject({
  universalId: z.string().min(1).max(160).optional(),
  id: z.string().min(1).max(64),
  objectId: z.string().min(1).max(64),
  label: localizedLabelSchema.optional(),
  kind: viewKindSchema.default('table'),
  columns: z.array(z.string().min(1)).default([]),
  defaultFilters: z.record(z.string(), z.unknown()).default({}),
  defaultSort: viewSortSchema.optional(),
  scope: viewScopeSchema.default('enterprise'),
  ownerUserId: z.string().optional(),
  origin: definitionOriginSchema.default('custom'),
  status: definitionStatusSchema.default('active'),
})
export type ViewDef = z.infer<typeof viewDefSchema>

export const objectDefSchema = z.strictObject({
  universalId: z.string().min(1).max(160),
  id: z.string().min(1).max(64),
  label: localizedLabelSchema,
  storage: objectStorageSchema.default('dataspace_collection'),
  subjectScope: subjectScopeSchema.default('none'),
  origin: definitionOriginSchema.default('custom'),
  status: definitionStatusSchema.default('active'),
  archivedAt: z.number().int().optional(),
  fields: z.array(fieldDefSchema).default([]),
})
export type ObjectDef = z.infer<typeof objectDefSchema>

export const businessDefinitionDocSchema = z.strictObject({
  templateId: z.string().optional(),
  templateVersion: z.string().optional(),
  title: z.string().default(''),
  roles: z.array(z.string()).default([]),
  memberTiers: z.array(z.string()).default([]),
  serviceIds: z.array(z.string()).default([]),
  teamIds: z.array(z.string()).default([]),
  spaceId: z.string().default('business_workspace'),
  objects: z.array(objectDefSchema).default([]),
  views: z.array(viewDefSchema).default([]),
})
export type BusinessDefinitionDoc = z.infer<typeof businessDefinitionDocSchema>

// --- Typed Definition Patches & Non-Destructive Plan / Rollback ---

export const definitionPatchOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('add_object'),
    object: objectDefSchema,
  }),
  z.strictObject({
    op: z.literal('update_object'),
    objectId: z.string().min(1),
    label: localizedLabelSchema.optional(),
    subjectScope: subjectScopeSchema.optional(),
  }),
  z.strictObject({
    op: z.literal('archive_object'),
    objectId: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('restore_object'),
    objectId: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('add_field'),
    objectId: z.string().min(1),
    field: fieldDefSchema,
  }),
  z.strictObject({
    op: z.literal('update_field'),
    objectId: z.string().min(1),
    fieldId: z.string().min(1),
    label: localizedLabelSchema.optional(),
    type: dynamicFieldTypeSchema.optional(),
    required: z.boolean().optional(),
    indexed: z.boolean().optional(),
    options: z.array(z.string()).optional(),
    targetObject: z.string().optional(),
    onDelete: relationOnDeleteSchema.optional(),
  }),
  z.strictObject({
    op: z.literal('archive_field'),
    objectId: z.string().min(1),
    fieldId: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('restore_field'),
    objectId: z.string().min(1),
    fieldId: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('upsert_view'),
    view: viewDefSchema,
  }),
  z.strictObject({
    op: z.literal('archive_view'),
    viewId: z.string().min(1),
  }),
])
export type DefinitionPatchOp = z.infer<typeof definitionPatchOpSchema>

export const definitionPatchSchema = z.strictObject({
  definitionId: z.string().optional(),
  summary: z.string().optional(),
  expectedBaseRevision: z.number().int().nonnegative().optional(),
  planDigest: z.string().optional(),
  ops: z.array(definitionPatchOpSchema).min(1),
})
export type DefinitionPatch = z.infer<typeof definitionPatchSchema>

export const typeConversionScanSchema = z.strictObject({
  objectId: z.string(),
  fieldId: z.string(),
  fromType: dynamicFieldTypeSchema,
  toType: dynamicFieldTypeSchema,
  totalRecords: z.number().int().nonnegative(),
  lossless: z.number().int().nonnegative(),
  lossy: z.number().int().nonnegative(),
  parse_error: z.number().int().nonnegative(),
  null: z.number().int().nonnegative(),
  sampleFailingRecordIds: z.array(z.string()).max(5),
})
export type TypeConversionScan = z.infer<typeof typeConversionScanSchema>

export const inboundLinkCheckSchema = z.strictObject({
  objectId: z.string(),
  fieldId: z.string().optional(),
  inboundLinkCount: z.number().int().nonnegative(),
  restrictLinkCount: z.number().int().nonnegative(),
  activeRuleRefCount: z.number().int().nonnegative(),
})
export type InboundLinkCheck = z.infer<typeof inboundLinkCheckSchema>

export const indexBackfillPlanSchema = z.strictObject({
  objectId: z.string(),
  fieldId: z.string(),
  rowCount: z.number().int().nonnegative(),
  mode: z.enum(['sync', 'async_job', 'drop']),
})
export type IndexBackfillPlan = z.infer<typeof indexBackfillPlanSchema>

export const definitionPlanDataSchema = z.strictObject({
  definitionId: z.string(),
  baseRevision: z.number().int().nonnegative(),
  nextRevision: z.number().int().positive(),
  planDigest: z.string(),
  rollbackable: z.boolean(),
  affectedCount: z.number().int().nonnegative(),
  affectedObjects: z.array(z.string()),
  typeScans: z.array(typeConversionScanSchema),
  inboundLinkChecks: z.array(inboundLinkCheckSchema),
  indexBackfills: z.array(indexBackfillPlanSchema),
  before: businessDefinitionDocSchema,
  after: businessDefinitionDocSchema,
  diff: z.unknown(),
  warnings: z.array(z.string()),
  expiresAt: z.number().int(),
})
export type DefinitionPlanData = z.infer<typeof definitionPlanDataSchema>

// --- 3-Way Template Merge & Pure Template Export ---

export const templateSchemaSnapshotSchema = z.strictObject({
  templateId: z.string().default(''),
  templateVersion: z.string().default(''),
  title: z.string().default(''),
  roles: z.array(z.string()).default([]),
  memberTiers: z.array(z.string()).default([]),
  objects: z.array(objectDefSchema).default([]),
  views: z.array(viewDefSchema).default([]),
})
export type TemplateSchemaSnapshot = z.infer<typeof templateSchemaSnapshotSchema>

export const templateMergeConflictSchema = z.strictObject({
  universalId: z.string(),
  objectId: z.string(),
  fieldId: z.string().optional(),
  property: z.string(),
  baseValue: z.unknown(),
  templateValue: z.unknown(),
  enterpriseValue: z.unknown(),
})
export type TemplateMergeConflict = z.infer<typeof templateMergeConflictSchema>

export const templateMergeDecisionSchema = z.strictObject({
  action: z.enum([
    'fast_forward_add',
    'fast_forward_update',
    'preserved_custom',
    'preserved_enterprise',
    'detach_to_custom',
    'archive_removed_empty',
    'conflict_kept_enterprise',
    'conflict_took_template',
  ]),
  universalId: z.string(),
  objectId: z.string(),
  fieldId: z.string().optional(),
  property: z.string().optional(),
  populatedRecords: z.number().int().nonnegative().optional(),
  detail: z.string(),
})
export type TemplateMergeDecision = z.infer<typeof templateMergeDecisionSchema>

export const templateUpgradePlanDataSchema = z.strictObject({
  definitionId: z.string(),
  baseRevision: z.number().int().nonnegative(),
  nextRevision: z.number().int().positive(),
  planDigest: z.string(),
  hasConflicts: z.boolean(),
  conflicts: z.array(templateMergeConflictSchema),
  decisions: z.array(templateMergeDecisionSchema),
  detachedToCustom: z.array(templateMergeDecisionSchema),
  before: businessDefinitionDocSchema,
  after: businessDefinitionDocSchema,
  warnings: z.array(z.string()),
})
export type TemplateUpgradePlanData = z.infer<typeof templateUpgradePlanDataSchema>

export const pureTemplateExportSchema = z.strictObject({
  schemaFormat: z.literal('value-brand-template-v1'),
  templateId: z.string(),
  templateVersion: z.string(),
  title: z.string(),
  exportedAt: z.number().int(),
  roles: z.array(z.string()),
  memberTiers: z.array(z.string()),
  objects: z.array(objectDefSchema),
  views: z.array(viewDefSchema),
  services: z.array(z.record(z.string(), z.unknown())),
  rules: z.array(z.record(z.string(), z.unknown())),
  containsBusinessData: z.literal(false),
})
export type PureTemplateExport = z.infer<typeof pureTemplateExportSchema>

// --- Zero-DDL Dynamic Records & Projections ---

export const dynamicRecordLinkViewSchema = z.strictObject({
  fieldId: z.string(),
  dstObject: z.string(),
  dstId: z.string(),
  onDelete: relationOnDeleteSchema,
  label: z.string().nullable(),
})
export type DynamicRecordLinkView = z.infer<typeof dynamicRecordLinkViewSchema>

export const dynamicRecordViewSchema = z.strictObject({
  recordId: z.string(),
  objectId: z.string(),
  spaceId: z.string(),
  subjectId: z.string().nullable(),
  revision: z.number().int().positive(),
  body: z.record(z.string(), z.unknown()),
  updatedBy: z.string(),
  updatedAt: z.number().int(),
  links: z.array(dynamicRecordLinkViewSchema).optional(),
})
export type DynamicRecordView = z.infer<typeof dynamicRecordViewSchema>

export const dynamicRecordQueryFilterSchema = z.strictObject({
  field: z.string().min(1),
  op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'prefix', 'is_null']),
  value: z.unknown().optional(),
})
export type DynamicRecordQueryFilter = z.infer<typeof dynamicRecordQueryFilterSchema>

export const dynamicRecordLinkFilterSchema = z.strictObject({
  fieldId: z.string().min(1).optional(),
  dstObject: z.string().min(1),
  dstId: z.string().min(1),
})
export type DynamicRecordLinkFilter = z.infer<typeof dynamicRecordLinkFilterSchema>

export const dynamicRecordQueryInputSchema = z.strictObject({
  definitionId: z.string().optional(),
  spaceId: z.string().optional(),
  objectId: z.string().min(1),
  subjectId: z.string().optional(),
  filters: z.array(dynamicRecordQueryFilterSchema).optional(),
  linkFilter: dynamicRecordLinkFilterSchema.optional(),
  sort: viewSortSchema.optional(),
  includeLinks: z.boolean().optional(),
  includeRawHistory: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
})
export type DynamicRecordQueryInput = z.infer<typeof dynamicRecordQueryInputSchema>

export const dynamicRecordQueryResultSchema = z.strictObject({
  objectId: z.string(),
  spaceId: z.string(),
  records: z.array(dynamicRecordViewSchema),
  total: z.number().int().nonnegative(),
  queryPlan: z.strictObject({
    usedFieldIndex: z.boolean(),
    indexedField: z.string().nullable().optional(),
    usedLinkIndex: z.boolean(),
    subjectScoped: z.boolean(),
  }),
})
export type DynamicRecordQueryResult = z.infer<typeof dynamicRecordQueryResultSchema>

// --- Cycle-Proof Declarative Rules Engine ---

export const ruleFilterOpSchema = z.enum([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is_null',
  'is_due',
  'changed_to',
])
export type RuleFilterOp = z.infer<typeof ruleFilterOpSchema>

export type RuleFilterAst =
  | { kind: 'and'; conditions: RuleFilterAst[] }
  | { kind: 'or'; conditions: RuleFilterAst[] }
  | { kind: 'not'; condition: RuleFilterAst }
  | { kind: 'predicate'; field: string; op: RuleFilterOp; value?: unknown }

export const ruleFilterAstSchema: z.ZodType<RuleFilterAst> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('and'),
      conditions: z.array(ruleFilterAstSchema).min(1).max(32),
    }),
    z.strictObject({
      kind: z.literal('or'),
      conditions: z.array(ruleFilterAstSchema).min(1).max(32),
    }),
    z.strictObject({
      kind: z.literal('not'),
      condition: ruleFilterAstSchema,
    }),
    z.strictObject({
      kind: z.literal('predicate'),
      field: z.string().min(1).max(64),
      op: ruleFilterOpSchema,
      value: z.unknown().optional(),
    }),
  ]),
)

export const ruleEventKindSchema = z.enum([
  'record.created',
  'record.updated',
  'record.archived',
  'record.upserted',
])
export type RuleEventKind = z.infer<typeof ruleEventKindSchema>

export const businessRuleRecordSchema = z.strictObject({
  ruleId: z.string(),
  definitionId: z.string(),
  objectId: z.string(),
  name: z.string(),
  eventKind: ruleEventKindSchema,
  watchFields: z.array(z.string()),
  filterAst: ruleFilterAstSchema,
  actionCommandId: z.string(),
  actionTemplate: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  revision: z.number().int().positive(),
  maxPerHour: z.number().int().positive(),
  cycleTrips: z.number().int().nonnegative(),
  pausedReason: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessRuleRecord = z.infer<typeof businessRuleRecordSchema>

export const businessRuleRunStatusSchema = z.enum([
  'queued',
  'executed',
  'approval_created',
  'skipped_disabled',
  'skipped_cycle',
  'skipped_rate_limit',
  'failed',
])
export type BusinessRuleRunStatus = z.infer<typeof businessRuleRunStatusSchema>

export const businessRuleRunRecordSchema = z.strictObject({
  runKey: z.string(),
  ruleId: z.string(),
  ruleRevision: z.number().int().positive(),
  eventId: z.string(),
  recordId: z.string(),
  depth: z.number().int().nonnegative(),
  status: businessRuleRunStatusSchema,
  jobId: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
})
export type BusinessRuleRunRecord = z.infer<typeof businessRuleRunRecordSchema>
