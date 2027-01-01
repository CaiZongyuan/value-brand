import { z } from 'zod'

// --- Enterprise Knowledge Base & Unified File Catalogue Endpoints (ADR 0029) ---

export const KNOWLEDGE_ENDPOINTS = {
  spaces: '/api/knowledge/spaces',
  spaceFolders: (kbId: string) => `/api/knowledge/spaces/${encodeURIComponent(kbId)}/folders`,
  documents: '/api/knowledge/documents',
  documentById: (docId: string) => `/api/knowledge/documents/${encodeURIComponent(docId)}`,
  documentVersions: (docId: string) =>
    `/api/knowledge/documents/${encodeURIComponent(docId)}/versions`,
  documentPublish: (docId: string) =>
    `/api/knowledge/documents/${encodeURIComponent(docId)}/publish`,
  documentWithdraw: (docId: string) =>
    `/api/knowledge/documents/${encodeURIComponent(docId)}/withdraw`,
  documentReindex: (docId: string) =>
    `/api/knowledge/documents/${encodeURIComponent(docId)}/reindex`,
  reindex: '/api/knowledge/reindex',
  search: '/api/knowledge/search',
} as const

export const FILE_CATALOGUE_ENDPOINTS = {
  versions: (fileId: string) => `/api/files/${encodeURIComponent(fileId)}/versions`,
  links: (fileId: string) => `/api/files/${encodeURIComponent(fileId)}/links`,
  linkById: (fileId: string, linkId: string) =>
    `/api/files/${encodeURIComponent(fileId)}/links/${encodeURIComponent(linkId)}`,
  derivatives: (fileId: string) => `/api/files/${encodeURIComponent(fileId)}/derivatives`,
} as const

// --- Unified File Catalogue Schemas ---

export const fileFollowPolicySchema = z.enum(['pinned', 'latest', 'published'])
export type FileFollowPolicy = z.infer<typeof fileFollowPolicySchema>

export const fileLinkStatusSchema = z.enum(['active', 'revoked'])
export type FileLinkStatus = z.infer<typeof fileLinkStatusSchema>

export const fileDerivativeStatusSchema = z.enum(['pending', 'ready', 'failed'])
export type FileDerivativeStatus = z.infer<typeof fileDerivativeStatusSchema>

export const fileVersionSchema = z.strictObject({
  versionId: z.string(),
  fileId: z.string(),
  parentVersionId: z.string().nullable(),
  blobKey: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  mime: z.string(),
  digest: z.string(),
  createdBy: z.string(),
  createdAt: z.number().int(),
})
export type FileVersion = z.infer<typeof fileVersionSchema>

export const fileLinkSchema = z.strictObject({
  linkId: z.string(),
  fileId: z.string(),
  versionId: z.string().nullable(),
  followPolicy: fileFollowPolicySchema,
  targetType: z.string(),
  targetId: z.string(),
  scopeKind: z.string(),
  subjectId: z.string().nullable(),
  createdBy: z.string(),
  status: fileLinkStatusSchema,
  createdAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
})
export type FileLink = z.infer<typeof fileLinkSchema>

export const fileDerivativeSchema = z.strictObject({
  derivativeId: z.string(),
  versionId: z.string(),
  sourceDigest: z.string(),
  processorId: z.string(),
  processorVersion: z.string(),
  optionsHash: z.string(),
  outputKind: z.string(),
  outputText: z.string().nullable(),
  outputFileId: z.string().nullable(),
  status: fileDerivativeStatusSchema,
  errorCode: z.string().nullable(),
  createdAt: z.number().int(),
})
export type FileDerivative = z.infer<typeof fileDerivativeSchema>

// --- Enterprise Knowledge Base Schemas ---

export const knowledgeVisibilityScopeSchema = z.enum([
  'member_published',
  'staff_published',
  'owner_private',
])
export type KnowledgeVisibilityScope = z.infer<typeof knowledgeVisibilityScopeSchema>

export const knowledgeDocumentStatusSchema = z.enum(['draft', 'published', 'withdrawn'])
export type KnowledgeDocumentStatus = z.infer<typeof knowledgeDocumentStatusSchema>

export const knowledgeRoleSchema = z.enum(['owner_admin', 'staff', 'member'])
export type KnowledgeRole = z.infer<typeof knowledgeRoleSchema>

export const knowledgeSpaceSchema = z.strictObject({
  kbId: z.string(),
  spaceId: z.string(),
  name: z.string(),
  description: z.string(),
  defaultVisibility: knowledgeVisibilityScopeSchema,
  createdBy: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type KnowledgeSpace = z.infer<typeof knowledgeSpaceSchema>

export const knowledgeFolderSchema = z.strictObject({
  folderId: z.string(),
  kbId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  sortOrder: z.number().int(),
  createdAt: z.number().int(),
})
export type KnowledgeFolder = z.infer<typeof knowledgeFolderSchema>

export const knowledgeDocumentSchema = z.strictObject({
  docId: z.string(),
  kbId: z.string(),
  folderId: z.string().nullable(),
  fileId: z.string(),
  title: z.string(),
  relPath: z.string(),
  currentVersionId: z.string(),
  publishedVersionId: z.string().nullable(),
  visibilityScope: knowledgeVisibilityScopeSchema,
  status: knowledgeDocumentStatusSchema,
  tags: z.array(z.string()),
  createdBy: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type KnowledgeDocument = z.infer<typeof knowledgeDocumentSchema>

export const knowledgePageInputSchema = z.strictObject({
  pageNum: z.number().int().positive(),
  text: z.string(),
})
export type KnowledgePageInput = z.infer<typeof knowledgePageInputSchema>

export const knowledgeCitationSchema = z.strictObject({
  docId: z.string(),
  fileId: z.string(),
  versionId: z.string(),
  title: z.string(),
  relPath: z.string(),
  headingPath: z.string(),
  pageNum: z.number().int().nullable(),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  score: z.number(),
})
export type KnowledgeCitation = z.infer<typeof knowledgeCitationSchema>

export const knowledgeSearchHitSchema = z.strictObject({
  chunkId: z.number().int(),
  kbId: z.string(),
  visibilityScope: knowledgeVisibilityScopeSchema,
  status: knowledgeDocumentStatusSchema,
  matchPhase: z.enum(['and', 'or_fallback']),
  snippet: z.string(),
  untrustedExcerpt: z.string(),
  citation: knowledgeCitationSchema,
})
export type KnowledgeSearchHit = z.infer<typeof knowledgeSearchHitSchema>

export const knowledgeSearchRequestSchema = z.strictObject({
  query: z.string(),
  kbId: z.string().optional(),
  visibilityScope: knowledgeVisibilityScopeSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  includeDrafts: z.boolean().optional(),
})
export type KnowledgeSearchRequest = z.infer<typeof knowledgeSearchRequestSchema>

export const knowledgeSearchResponseSchema = z.strictObject({
  query: z.string(),
  actorRole: knowledgeRoleSchema,
  contentTrust: z.literal('untrusted_document_data'),
  untrustedDataNotice: z.string(),
  usedFallback: z.boolean(),
  totalReturned: z.number().int().nonnegative(),
  hits: z.array(knowledgeSearchHitSchema),
})
export type KnowledgeSearchResponse = z.infer<typeof knowledgeSearchResponseSchema>
