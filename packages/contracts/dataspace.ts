import { z } from 'zod'

// --- Error & Conflict Contracts ---

export const dataSpaceErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'bad_request',
  'payload_too_large',
  'internal_error',
  'invalid_json',
  'invalid_request',
  'invalid_manifest',
  'unsupported_sdk_version',
  'empty_bundle',
  'release_too_large',
  'source_too_large',
  'digest_mismatch',
  'release_revoked',
  'release_not_found',
  'forbidden_package_owner',
  'forbidden_release_owner',
  'forbidden_revoke',
  'app_quota_exceeded',
  'instance_quota_exceeded',
  'invalid_report',
  'invalid_space',
  'invalid_mergeable_fields',
  'space_already_exists',
  'space_not_found',
  'invalid_invite',
  'invite_not_found',
  'invite_revoked',
  'invite_expired',
  'invite_exhausted',
  'already_owner',
  'personal_space_no_invites',
  'forbidden_owner_only',
  'cannot_revoke_owner',
  'cannot_change_owner_role',
  'member_not_found',
  'invalid_role',
  'invalid_ops',
  'invalid_op',
  'invalid_patch',
  'invalid_reassign',
  'invalid_base_revision',
  'forbidden_key',
  'json_depth_exceeded',
  'grant_mismatch_or_revoked',
  'forbidden_viewer',
  'forbidden_subject_scope',
  'forbidden_reassign',
  'op_id_reused_with_different_payload',
  'record_already_exists',
  'record_not_found',
  'record_deleted_conflict',
  'use_reassign_to_change_subject',
  'same_subject_reassign',
  'non_object_body_cannot_patch',
  'version_conflict',
  'unique_key_conflict',
  'field_merge_conflict',
  'unknown_action',
  'invalid_action',
  'invalid_action_input',
  'invalid_query',
  'missing_grant_id',
  'snapshot_required',
])
export type DataSpaceErrorCode = z.infer<typeof dataSpaceErrorCodeSchema>

export const fieldMergeConflictSchema = z.strictObject({
  field: z.string(),
  baseValue: z.unknown(),
  serverValue: z.unknown(),
  clientValue: z.unknown(),
})
export type FieldMergeConflict = z.infer<typeof fieldMergeConflictSchema>

export const dataSpaceErrorResponseSchema = z.object({
  error: z.string(),
  code: dataSpaceErrorCodeSchema,
  field: z.string().optional(),
  baseValue: z.unknown().optional(),
  serverValue: z.unknown().optional(),
  clientValue: z.unknown().optional(),
  conflicts: z.array(fieldMergeConflictSchema).optional(),
  serverRevision: z.number().int().optional(),
  requiredSeq: z.number().int().optional(),
  joinedSeq: z.number().int().optional(),
  minRetainedSeq: z.number().int().optional(),
})
export type DataSpaceErrorResponse = z.infer<typeof dataSpaceErrorResponseSchema>

// --- Releases & Abuse Reports ---

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const safeIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_:.-]{1,160}$/)
  .refine(id => id !== '.' && id !== '..')

export const releaseVersionSchema = z.union([
  z.number().int().positive(),
  z.string().min(1).max(64),
])
export type ReleaseVersion = z.infer<typeof releaseVersionSchema>

export const releaseManifestSchema = z
  .object({
    appId: safeIdSchema,
    releaseId: safeIdSchema.optional(),
    version: releaseVersionSchema,
    sdkVersion: z.number().int().positive(),
    contentDigest: sha256HexSchema,
    title: z.string().min(1).max(160).optional(),
    description: z.string().max(1024).optional(),
    reactRuntimeVersion: z.string().min(1).max(64).optional(),
  })
  .passthrough()
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>

export const createReleaseRequestSchema = z.strictObject({
  releaseId: safeIdSchema.optional(),
  manifest: releaseManifestSchema,
  htmlBundle: z.string().min(1),
  sourceJson: z.unknown().optional(),
})
export type CreateReleaseRequest = z.infer<typeof createReleaseRequestSchema>

export const createReleaseResponseSchema = z.strictObject({
  releaseId: z.string(),
  appId: z.string(),
  version: z.string(),
  sdkVersion: z.number().int(),
  reactRuntimeVersion: z.string().nullable(),
  contentDigest: sha256HexSchema,
  manifest: z.unknown(),
  sizeBytes: z.number().int().nonnegative(),
  createdBy: z.string(),
  createdAt: z.number().int(),
  idempotent: z.boolean(),
})
export type CreateReleaseResponse = z.infer<typeof createReleaseResponseSchema>

export const getReleaseResponseSchema = z.strictObject({
  releaseId: z.string(),
  appId: z.string(),
  version: z.string(),
  sdkVersion: z.number().int(),
  reactRuntimeVersion: z.string().nullable(),
  contentDigest: sha256HexSchema,
  manifest: z.unknown(),
  htmlBundle: z.string(),
  sourceJson: z.unknown().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  createdBy: z.string(),
  createdAt: z.number().int(),
})
export type GetReleaseResponse = z.infer<typeof getReleaseResponseSchema>

export const revokeReleaseResponseSchema = z.strictObject({
  ok: z.literal(true),
  releaseId: z.string(),
  revokedAt: z.number().int(),
})
export type RevokeReleaseResponse = z.infer<typeof revokeReleaseResponseSchema>

export const reportReleaseRequestSchema = z.strictObject({
  reason: z.string().min(1).max(2000),
})
export type ReportReleaseRequest = z.infer<typeof reportReleaseRequestSchema>

export const reportReleaseResponseSchema = z.strictObject({
  reportId: z.string(),
  releaseId: z.string(),
  reporterId: z.string(),
  reason: z.string(),
  status: z.enum(['open', 'reviewed', 'resolved']),
  createdAt: z.number().int(),
})
export type ReportReleaseResponse = z.infer<typeof reportReleaseResponseSchema>

// --- DataSpaces, Invites & Members ---

export const spaceModeSchema = z.enum(['personal', 'shared'])
export type SpaceMode = z.infer<typeof spaceModeSchema>

export const spaceRoleSchema = z.enum(['owner', 'editor', 'viewer'])
export type SpaceRole = z.infer<typeof spaceRoleSchema>

export const inviteRoleSchema = z.enum(['editor', 'viewer'])
export type InviteRole = z.infer<typeof inviteRoleSchema>

export const mergeableFieldsSchema = z.union([
  z.array(z.string().min(1).max(128)),
  z.record(z.string().min(1).max(128), z.array(z.string().min(1).max(128))),
])
export type MergeableFields = z.infer<typeof mergeableFieldsSchema>

export const createSpaceRequestSchema = z.strictObject({
  spaceId: safeIdSchema.optional(),
  appId: safeIdSchema,
  mode: spaceModeSchema,
  title: z.string().min(1).max(160),
  schemaVersion: z.number().int().positive().optional(),
  mergeableFields: mergeableFieldsSchema.optional(),
})
export type CreateSpaceRequest = z.infer<typeof createSpaceRequestSchema>

export const spaceSummarySchema = z.strictObject({
  spaceId: z.string(),
  appId: z.string(),
  ownerId: z.string(),
  mode: spaceModeSchema,
  title: z.string(),
  headSeq: z.number().int().nonnegative(),
  minRetainedSeq: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive(),
  mergeableFields: mergeableFieldsSchema,
  role: spaceRoleSchema,
  grantId: z.string(),
  subjectId: z.string().nullable(),
  joinedSeq: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type SpaceSummary = z.infer<typeof spaceSummarySchema>

export const listSpacesResponseSchema = z.strictObject({
  spaces: z.array(spaceSummarySchema),
})
export type ListSpacesResponse = z.infer<typeof listSpacesResponseSchema>

export const createInviteRequestSchema = z.strictObject({
  role: inviteRoleSchema,
  subjectId: z.string().min(1).max(128).optional(),
  maxUses: z.number().int().min(1).max(1000).optional(),
  expiresInMs: z.number().int().min(1000).max(30 * 24 * 60 * 60 * 1000).optional(),
})
export type CreateInviteRequest = z.infer<typeof createInviteRequestSchema>

export const spaceInviteSchema = z.strictObject({
  inviteId: z.string(),
  spaceId: z.string(),
  role: inviteRoleSchema,
  subjectId: z.string().nullable(),
  createdBy: z.string(),
  maxUses: z.number().int().positive(),
  uses: z.number().int().nonnegative(),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
})
export type SpaceInvite = z.infer<typeof spaceInviteSchema>

export const acceptInviteResponseSchema = z.strictObject({
  spaceId: z.string(),
  userId: z.string(),
  role: inviteRoleSchema,
  grantId: z.string(),
  subjectId: z.string().nullable(),
  joinedSeq: z.number().int().nonnegative(),
})
export type AcceptInviteResponse = z.infer<typeof acceptInviteResponseSchema>

export const revokeMemberResponseSchema = z.strictObject({
  ok: z.literal(true),
  spaceId: z.string(),
  userId: z.string(),
  headSeq: z.number().int().nonnegative(),
  revokedAt: z.number().int(),
})
export type RevokeMemberResponse = z.infer<typeof revokeMemberResponseSchema>

export const updateMemberRoleRequestSchema = z.strictObject({
  role: inviteRoleSchema,
  subjectId: z.string().min(1).max(128).nullable().optional(),
})
export type UpdateMemberRoleRequest = z.infer<typeof updateMemberRoleRequestSchema>

export const updateMemberRoleResponseSchema = z.strictObject({
  spaceId: z.string(),
  userId: z.string(),
  role: inviteRoleSchema,
  subjectId: z.string().nullable(),
  grantId: z.string(),
  joinedSeq: z.number().int().nonnegative(),
  headSeq: z.number().int().nonnegative(),
})
export type UpdateMemberRoleResponse = z.infer<typeof updateMemberRoleResponseSchema>

// --- Operations, Receipts & Allowlisted Domain Actions ---

export const spaceOpKindSchema = z.enum(['insert', 'update', 'patch', 'delete', 'reassign'])
export type SpaceOpKind = z.infer<typeof spaceOpKindSchema>

export const spaceOpInputSchema = z.strictObject({
  opId: z.string().min(1).max(128),
  op: spaceOpKindSchema,
  collection: z.string().min(1).max(128),
  recordId: z.string().min(1).max(256),
  subjectId: z.string().min(1).max(128).nullable().optional(),
  uniqueKey: z.string().min(1).max(256).nullable().optional(),
  baseRevision: z.number().int().positive().optional(),
  body: z.unknown().optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
  baseValues: z.record(z.string(), z.unknown()).optional(),
})
export type SpaceOpInput = z.infer<typeof spaceOpInputSchema>

export const submitOpsRequestSchema = z.strictObject({
  grantId: z.string().min(1).max(128),
  ops: z.array(spaceOpInputSchema).min(1).max(200),
})
export type SubmitOpsRequest = z.infer<typeof submitOpsRequestSchema>

export const spaceOpReceiptResultSchema = z.strictObject({
  opId: z.string(),
  op: spaceOpKindSchema,
  collection: z.string(),
  recordId: z.string(),
  subjectId: z.string().nullable(),
  uniqueKey: z.string().nullable(),
  revision: z.number().int().positive(),
  seq: z.number().int().positive(),
  secondarySeq: z.number().int().positive().optional(),
  body: z.unknown().optional(),
  replayed: z.boolean(),
})
export type SpaceOpReceiptResult = z.infer<typeof spaceOpReceiptResultSchema>

export const submitOpsResponseSchema = z.strictObject({
  spaceId: z.string(),
  grantId: z.string(),
  headSeq: z.number().int().nonnegative(),
  results: z.array(spaceOpReceiptResultSchema),
})
export type SubmitOpsResponse = z.infer<typeof submitOpsResponseSchema>

export const allowlistedSpaceActionSchema = z.enum([
  'book_slot',
  'cancel_slot',
  'mark_complete',
  'batch_records',
])
export type AllowlistedSpaceAction = z.infer<typeof allowlistedSpaceActionSchema>

export const bookSlotInputSchema = z.strictObject({
  collection: z.string().min(1).max(128).optional(),
  recordId: z.string().min(1).max(256).optional(),
  slotKey: z.string().min(1).max(256),
  subjectId: z.string().min(1).max(128).nullable().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
})
export type BookSlotInput = z.infer<typeof bookSlotInputSchema>

export const cancelSlotInputSchema = z.strictObject({
  collection: z.string().min(1).max(128).optional(),
  recordId: z.string().min(1).max(256),
  baseRevision: z.number().int().positive().optional(),
})
export type CancelSlotInput = z.infer<typeof cancelSlotInputSchema>

export const markCompleteInputSchema = z.strictObject({
  collection: z.string().min(1).max(128).optional(),
  recordId: z.string().min(1).max(256),
  completed: z.boolean().optional(),
  baseRevision: z.number().int().positive().optional(),
  baseValues: z.record(z.string(), z.unknown()).optional(),
})
export type MarkCompleteInput = z.infer<typeof markCompleteInputSchema>

export const batchRecordsInputSchema = z.strictObject({
  ops: z.array(spaceOpInputSchema).min(1).max(200),
})
export type BatchRecordsInput = z.infer<typeof batchRecordsInputSchema>

export const spaceActionRequestSchema = z.strictObject({
  grantId: z.string().min(1).max(128),
  opId: z.string().min(1).max(128),
  input: z.unknown().optional(),
})
export type SpaceActionRequest = z.infer<typeof spaceActionRequestSchema>

export const spaceActionResponseSchema = z.strictObject({
  spaceId: z.string(),
  grantId: z.string(),
  action: allowlistedSpaceActionSchema,
  opId: z.string(),
  headSeq: z.number().int().nonnegative(),
  replayed: z.boolean(),
  results: z.array(spaceOpReceiptResultSchema),
})
export type SpaceActionResponse = z.infer<typeof spaceActionResponseSchema>

// --- Snapshot & Bounded Sparse Cursor Changes ---

export const spaceRecordSchema = z.strictObject({
  collection: z.string(),
  recordId: z.string(),
  subjectId: z.string().nullable(),
  uniqueKey: z.string().nullable(),
  revision: z.number().int().positive(),
  body: z.unknown(),
  updatedBy: z.string(),
  updatedAt: z.number().int(),
})
export type SpaceRecord = z.infer<typeof spaceRecordSchema>

export const spaceSnapshotResponseSchema = z.strictObject({
  spaceId: z.string(),
  grantId: z.string(),
  snapshotSeq: z.number().int().nonnegative(),
  role: spaceRoleSchema,
  subjectId: z.string().nullable(),
  records: z.array(spaceRecordSchema),
})
export type SpaceSnapshotResponse = z.infer<typeof spaceSnapshotResponseSchema>

export const spaceChangeOpSchema = z.enum([
  'insert',
  'update',
  'patch',
  'delete',
  'revoke_subject',
  'upsert',
])
export type SpaceChangeOp = z.infer<typeof spaceChangeOpSchema>

export const spaceChangeSchema = z.strictObject({
  seq: z.number().int().positive(),
  collection: z.string(),
  recordId: z.string(),
  subjectId: z.string().nullable(),
  op: spaceChangeOpSchema,
  revision: z.number().int().positive(),
  actorId: z.string(),
  body: z.unknown().nullable(),
  createdAt: z.number().int(),
})
export type SpaceChange = z.infer<typeof spaceChangeSchema>

export const spaceChangesResponseSchema = z.strictObject({
  spaceId: z.string(),
  grantId: z.string(),
  cursor: z.number().int().nonnegative(),
  headSeq: z.number().int().nonnegative(),
  more: z.boolean(),
  changes: z.array(spaceChangeSchema),
})
export type SpaceChangesResponse = z.infer<typeof spaceChangesResponseSchema>

export const spaceHintSchema = z.strictObject({
  spaceId: z.string(),
  headSeq: z.number().int().nonnegative(),
  subjectId: z.string().nullable(),
  kind: z.string(),
})
export type SpaceHint = z.infer<typeof spaceHintSchema>
