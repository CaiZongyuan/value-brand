import { z } from 'zod'

// --- Resumable Chunked Upload & File Derivative Extraction Endpoints (Issue #8 M3/M4) ---

export const FILE_UPLOAD_ENDPOINTS = {
  init: '/api/files/uploads/init',
  session: (sessionId: string) => `/api/files/uploads/${encodeURIComponent(sessionId)}`,
  chunk: (sessionId: string, index: number) =>
    `/api/files/uploads/${encodeURIComponent(sessionId)}/chunks/${index}`,
  complete: (sessionId: string) =>
    `/api/files/uploads/${encodeURIComponent(sessionId)}/complete`,
  abort: (sessionId: string) => `/api/files/uploads/${encodeURIComponent(sessionId)}`,
  extract: (fileId: string) => `/api/files/${encodeURIComponent(fileId)}/extract`,
} as const

export const UPLOAD_MIN_CHUNK_BYTES = 256 * 1024
export const UPLOAD_DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024
export const UPLOAD_MAX_CHUNK_BYTES = 8 * 1024 * 1024
export const UPLOAD_MAX_TOTAL_BYTES = 1_073_741_824
export const UPLOAD_MAX_CHUNKS = 2048

// --- Resumable Chunked Upload Schemas ---

export const uploadSessionStatusSchema = z.enum(['open', 'completed', 'aborted', 'expired'])
export type UploadSessionStatus = z.infer<typeof uploadSessionStatusSchema>

export const uploadInitRequestSchema = z.strictObject({
  filename: z.string().min(1).max(240),
  mime: z.string().min(1).max(256),
  totalBytes: z.number().int().min(1).max(UPLOAD_MAX_TOTAL_BYTES),
  chunkSize: z.number().int().min(1).optional(),
  expectedSha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional(),
  roomId: z.string().min(1).max(128).optional(),
})
export type UploadInitRequest = z.infer<typeof uploadInitRequestSchema>

export const uploadInitResponseSchema = z.strictObject({
  sessionId: z.string(),
  chunkSize: z.number().int().min(UPLOAD_MIN_CHUNK_BYTES).max(UPLOAD_MAX_CHUNK_BYTES),
  totalChunks: z.number().int().min(1).max(UPLOAD_MAX_CHUNKS),
  expiresAt: z.number().int(),
  status: z.literal('open'),
})
export type UploadInitResponse = z.infer<typeof uploadInitResponseSchema>

export const uploadChunkResponseSchema = z.strictObject({
  sessionId: z.string(),
  chunkIndex: z.number().int().nonnegative(),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().length(64),
  uploadedCount: z.number().int().positive(),
  totalChunks: z.number().int().positive(),
})
export type UploadChunkResponse = z.infer<typeof uploadChunkResponseSchema>

export const uploadSessionStatusResponseSchema = z.strictObject({
  sessionId: z.string(),
  filename: z.string(),
  declaredMime: z.string(),
  totalBytes: z.number().int().positive(),
  chunkSize: z.number().int().positive(),
  totalChunks: z.number().int().positive(),
  status: uploadSessionStatusSchema,
  uploadedChunks: z.array(z.number().int().nonnegative()),
  fileId: z.string().nullable(),
  versionId: z.string().nullable(),
  expiresAt: z.number().int(),
})
export type UploadSessionStatusResponse = z.infer<typeof uploadSessionStatusResponseSchema>

export const uploadCompleteResponseSchema = z.strictObject({
  ok: z.literal(true),
  sessionId: z.string(),
  fileId: z.string(),
  versionId: z.string(),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().positive(),
  mime: z.string(),
})
export type UploadCompleteResponse = z.infer<typeof uploadCompleteResponseSchema>

export const uploadAbortResponseSchema = z.strictObject({
  ok: z.literal(true),
  sessionId: z.string(),
  status: z.literal('aborted'),
})
export type UploadAbortResponse = z.infer<typeof uploadAbortResponseSchema>

// --- File Derivative Extraction Schemas ---

export const fileExtractKindSchema = z.enum(['text', 'transcript', 'ocr', 'summary'])
export type FileExtractKind = z.infer<typeof fileExtractKindSchema>

export const fileExtractPageInputSchema = z.strictObject({
  page: z.number().int().positive(),
  text: z.string(),
})
export type FileExtractPageInput = z.infer<typeof fileExtractPageInputSchema>

export const fileExtractRequestSchema = z.strictObject({
  kind: fileExtractKindSchema.optional(),
  text: z.string().optional(),
  pages: z.array(fileExtractPageInputSchema).optional(),
  processor: z.string().min(1).max(64).optional(),
  optionsHash: z.string().max(128).optional(),
  maxChars: z.number().int().min(1).max(65_536).optional(),
})
export type FileExtractRequest = z.infer<typeof fileExtractRequestSchema>

export const fileExtractReadyResponseSchema = z.strictObject({
  fileId: z.string(),
  versionId: z.string(),
  derivativeId: z.string(),
  kind: fileExtractKindSchema,
  status: z.literal('ready'),
  cached: z.boolean(),
  excerpt: z.string(),
  charCount: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  processor: z.string(),
})
export type FileExtractReadyResponse = z.infer<typeof fileExtractReadyResponseSchema>

export const fileExtractPendingResponseSchema = z.strictObject({
  fileId: z.string(),
  versionId: z.string().nullable(),
  kind: fileExtractKindSchema,
  status: z.enum(['NEEDS_CLIENT_EXTRACTION', 'UNSUPPORTED_FORMAT']),
  mime: z.string(),
  cached: z.literal(false),
  message: z.string(),
})
export type FileExtractPendingResponse = z.infer<typeof fileExtractPendingResponseSchema>

export const fileExtractResponseSchema = z.union([
  fileExtractReadyResponseSchema,
  fileExtractPendingResponseSchema,
])
export type FileExtractResponse = z.infer<typeof fileExtractResponseSchema>
