export const CURRENT_SDK_VERSION = 1 as const
export const MIN_SUPPORTED_SDK_VERSION = 1 as const

export type AppKind = 'web' | 'react' | 'plugin'

/**
 * Unified 5-ID identity model across app lifecycle, releases, installations, spaces, and drafts.
 */
export type AppIdentity = {
  /** Stable logical app identifier across versions and updates. */
  appId: string
  /** Immutable release package identifier for a specific built version. */
  releaseId: string
  /** Per-device / per-partition installation identifier. */
  installationId: string
  /** Optional collaborative or personal data space identifier. */
  spaceId?: string
  /** Optional in-progress development draft identifier. */
  draftId?: string
}

export type FieldType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'json'

export type CollectionSchema = {
  description?: string
  fields?: Record<string, { type: FieldType; required?: boolean }>
  indexes?: string[]
  /** When false, body must be a plain JSON object; defaults to true (arbitrary JSON incl. arrays). */
  allowNonObjectBody?: boolean
}

export type AppPermission =
  | 'storage'
  | 'files'
  | 'actions'
  | 'plugin:device'
  | 'plugin:calendar'
  | 'plugin:agent'
  | 'plugin:web'
  | 'plugin:mcp'
  | `plugin:${string}`

export type AppActionDescriptor = {
  file?: string
  description?: string
  requiresApproval?: boolean
  timeoutMs?: number
}

/**
 * Apple App Store Guideline 4.7 compliance metadata & moderation hooks.
 */
export type AppMetadata = {
  name?: string
  description?: string
  author?: string
  publisherId?: string
  privacyPolicyUrl?: string
  reportAbuseChannel?: string
  ageRating?: string
  category?: string
  createdAt?: number
  updatedAt?: number
}

export type AppAbuseInfo = {
  flagged: boolean
  reason?: string
  reportedAt?: number
  status?: 'none' | 'flagged' | 'suspended'
}

export type AppManifest = {
  /** Stable logical application ID. */
  appId: string
  /** Immutable release ID for this exact artifact. */
  releaseId: string
  /** Monotonically increasing positive integer release number. */
  version: number
  /** Target App SDK major version required by this release. */
  sdkVersion: number
  /** Host React runtime version required when React is externalized (e.g. "19.3.1"). */
  reactRuntimeVersion?: string
  /** Lowercase hex SHA-256 content digest (64 chars) of the immutable compiled artifact. */
  contentDigest: string
  /** Optional installation ID bound at install time. */
  installationId?: string
  /** Optional data space ID bound for personal/shared storage. */
  spaceId?: string
  /** Optional draft ID from which this release originated. */
  draftId?: string
  /** Human-readable display title. */
  title: string
  /** Runtime tier kind. */
  kind: AppKind
  /** Safe relative entry path inside the app package. */
  entry: string
  /** Optional structured collection schemas. */
  dataSchema?: Record<string, CollectionSchema>
  /** Declared capability permissions. */
  permissions?: AppPermission[]
  /** Declared local or sandboxed actions. */
  actions?: Record<string, AppActionDescriptor>
  /** Per-collection field names eligible for field-level CRDT / merge resolution. */
  mergeableFields?: Record<string, string[]>
  /** Apple 4.7 kill-switch / abuse moderation flag. */
  abused?: boolean
  /** Optional structured abuse moderation state. */
  abuseInfo?: AppAbuseInfo
  /** Apple 4.7 publisher/privacy/abuse-reporting metadata. */
  metadata?: AppMetadata
}

export type ManifestDegradationMode = 'upgrade-required' | 'abused-blocked'

export type ManifestValidationResult =
  | {
      ok: true
      manifest: AppManifest
      degraded: false
    }
  | {
      ok: false
      code: 'UNSUPPORTED_SDK_VERSION'
      degraded: true
      fallbackMode: 'upgrade-required'
      requiredSdkVersion: number
      supportedSdkVersion: number
      message: string
      partialManifest: Partial<AppManifest>
    }
  | {
      ok: false
      code: 'INVALID_MANIFEST'
      degraded: false
      message: string
      issues: string[]
    }

export class UnsupportedSdkVersionError extends Error {
  readonly code = 'UNSUPPORTED_SDK_VERSION' as const
  readonly degraded = true as const
  readonly fallbackMode = 'upgrade-required' as const
  readonly requiredSdkVersion: number
  readonly supportedSdkVersion: number

  constructor(requiredSdkVersion: number, supportedSdkVersion: number) {
    super(
      `This app requires App SDK v${requiredSdkVersion}, but this host supports up to v${supportedSdkVersion}. Please update the host app.`,
    )
    this.name = 'UnsupportedSdkVersionError'
    this.requiredSdkVersion = requiredSdkVersion
    this.supportedSdkVersion = supportedSdkVersion
  }
}

export class InvalidManifestError extends Error {
  readonly code = 'INVALID_MANIFEST' as const
  readonly issues: string[]

  constructor(issues: string[]) {
    super(`Invalid app manifest: ${issues.join('; ')}`)
    this.name = 'InvalidManifestError'
    this.issues = issues
  }
}

const SHA256_HEX = /^[a-f0-9]{64}$/
const SAFE_ID = /^[a-zA-Z0-9_:.-]{1,160}$/
const SEMVER_LIKE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const ALLOWED_KINDS = new Set<AppKind>(['web', 'react', 'plugin'])
const ALLOWED_FIELD_TYPES = new Set<FieldType>(['string', 'number', 'boolean', 'object', 'array', 'json'])
const KNOWN_MANIFEST_KEYS = new Set([
  'appId',
  'releaseId',
  'version',
  'sdkVersion',
  'reactRuntimeVersion',
  'contentDigest',
  'installationId',
  'spaceId',
  'draftId',
  'title',
  'kind',
  'entry',
  'dataSchema',
  'permissions',
  'actions',
  'mergeableFields',
  'abused',
  'abuseInfo',
  'metadata',
])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isSafeName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 256 &&
    !FORBIDDEN_KEYS.has(name) &&
    !Object.hasOwn(Object.prototype, name)
  )
}

export function isSafeRelativeEntry(entry: string): boolean {
  if (typeof entry !== 'string' || !entry || entry.length > 512) return false
  if (/[\\:%?#\x00-\x1f\x7f]/.test(entry)) return false
  return entry
    .split('/')
    .every(part => part.length > 0 && part === part.trim() && part !== '.' && part !== '..' && isSafeName(part))
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && value !== '.' && value !== '..' && isSafeName(value)
}

function hasForbiddenOwnKeys(obj: Record<string, unknown>): boolean {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return true
  }
  return false
}

/**
 * Computes lowercase 64-char SHA-256 hex digest using Web Crypto.
 */
export async function computeContentDigest(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Validates an untrusted app manifest with graceful degradation for unknown higher sdkVersion.
 */
export function validateAppManifest(
  raw: unknown,
  options: { maxSupportedSdkVersion?: number; minSupportedSdkVersion?: number } = {},
): ManifestValidationResult {
  const maxSdk = options.maxSupportedSdkVersion ?? CURRENT_SDK_VERSION
  const minSdk = options.minSupportedSdkVersion ?? MIN_SUPPORTED_SDK_VERSION

  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_MANIFEST', degraded: false, message: 'Manifest must be a plain object', issues: ['Manifest must be a plain object'] }
  }
  if (hasForbiddenOwnKeys(raw)) {
    return { ok: false, code: 'INVALID_MANIFEST', degraded: false, message: 'Manifest contains forbidden prototype keys', issues: ['Manifest contains forbidden prototype keys'] }
  }

  // Check sdkVersion first so unknown future versions degrade cleanly even if they include new manifest fields.
  const rawSdkVersion = raw.sdkVersion
  if (typeof rawSdkVersion !== 'number' || !Number.isInteger(rawSdkVersion) || rawSdkVersion < minSdk) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      degraded: false,
      message: `sdkVersion must be an integer >= ${minSdk}`,
      issues: [`sdkVersion must be an integer >= ${minSdk}`],
    }
  }
  if (rawSdkVersion > maxSdk) {
    const partialManifest: Partial<AppManifest> = {
      sdkVersion: rawSdkVersion,
      ...(isValidId(raw.appId) ? { appId: raw.appId } : {}),
      ...(isValidId(raw.releaseId) ? { releaseId: raw.releaseId } : {}),
      ...(typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 1 ? { version: raw.version } : {}),
      ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim().slice(0, 160) } : {}),
      ...(typeof raw.abused === 'boolean' ? { abused: raw.abused } : {}),
    }
    return {
      ok: false,
      code: 'UNSUPPORTED_SDK_VERSION',
      degraded: true,
      fallbackMode: 'upgrade-required',
      requiredSdkVersion: rawSdkVersion,
      supportedSdkVersion: maxSdk,
      message: `App requires SDK v${rawSdkVersion}, which is newer than supported SDK v${maxSdk}.`,
      partialManifest,
    }
  }

  const issues: string[] = []
  for (const key of Object.keys(raw)) {
    if (!KNOWN_MANIFEST_KEYS.has(key)) issues.push(`Unknown manifest field: ${key}`)
  }

  if (!isValidId(raw.appId)) issues.push('appId must be a valid non-empty identifier')
  if (!isValidId(raw.releaseId)) issues.push('releaseId must be a valid non-empty identifier')
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    issues.push('version must be a positive integer')
  }
  if (typeof raw.contentDigest !== 'string' || !SHA256_HEX.test(raw.contentDigest)) {
    issues.push('contentDigest must be a 64-character lowercase SHA-256 hex string')
  }
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 160) {
    issues.push('title must be a non-empty string (<= 160 chars)')
  }
  if (typeof raw.kind !== 'string' || !ALLOWED_KINDS.has(raw.kind as AppKind)) {
    issues.push('kind must be "web", "react", or "plugin"')
  }
  if (typeof raw.entry !== 'string' || !isSafeRelativeEntry(raw.entry)) {
    issues.push('entry must be a safe relative path')
  }

  if (raw.reactRuntimeVersion !== undefined) {
    if (typeof raw.reactRuntimeVersion !== 'string' || raw.reactRuntimeVersion.length > 64 || !SEMVER_LIKE.test(raw.reactRuntimeVersion)) {
      issues.push('reactRuntimeVersion must be a valid semver string')
    }
  }
  for (const optId of ['installationId', 'spaceId', 'draftId'] as const) {
    if (raw[optId] !== undefined && !isValidId(raw[optId])) {
      issues.push(`${optId} must be a valid identifier when provided`)
    }
  }

  if (raw.dataSchema !== undefined) {
    if (!isPlainObject(raw.dataSchema) || hasForbiddenOwnKeys(raw.dataSchema)) {
      issues.push('dataSchema must be a plain object')
    } else {
      for (const [col, schema] of Object.entries(raw.dataSchema)) {
        if (!isSafeName(col) || !isPlainObject(schema) || hasForbiddenOwnKeys(schema)) {
          issues.push(`Invalid collection schema for "${col}"`)
          continue
        }
        if (schema.fields !== undefined) {
          if (!isPlainObject(schema.fields) || hasForbiddenOwnKeys(schema.fields)) {
            issues.push(`Invalid fields map in dataSchema["${col}"]`)
          } else {
            for (const [fieldName, fieldDef] of Object.entries(schema.fields)) {
              if (
                !isSafeName(fieldName) ||
                !isPlainObject(fieldDef) ||
                typeof fieldDef.type !== 'string' ||
                !ALLOWED_FIELD_TYPES.has(fieldDef.type as FieldType)
              ) {
                issues.push(`Invalid field definition "${col}.${fieldName}"`)
              }
            }
          }
        }
        if (schema.indexes !== undefined) {
          if (!Array.isArray(schema.indexes) || !schema.indexes.every(idx => typeof idx === 'string' && isSafeName(idx))) {
            issues.push(`Invalid indexes in dataSchema["${col}"]`)
          }
        }
        if (schema.allowNonObjectBody !== undefined && typeof schema.allowNonObjectBody !== 'boolean') {
          issues.push(`allowNonObjectBody in dataSchema["${col}"] must be boolean`)
        }
      }
    }
  }

  if (raw.permissions !== undefined) {
    if (
      !Array.isArray(raw.permissions) ||
      raw.permissions.length > 64 ||
      !raw.permissions.every(p => typeof p === 'string' && p.length > 0 && p.length <= 128 && isSafeName(p))
    ) {
      issues.push('permissions must be an array of valid permission strings')
    }
  }

  if (raw.actions !== undefined) {
    if (!isPlainObject(raw.actions) || hasForbiddenOwnKeys(raw.actions)) {
      issues.push('actions must be a plain object')
    } else {
      for (const [name, desc] of Object.entries(raw.actions)) {
        if (!isSafeName(name) || !isPlainObject(desc) || hasForbiddenOwnKeys(desc)) {
          issues.push(`Invalid action descriptor "${name}"`)
          continue
        }
        if (desc.file !== undefined && (typeof desc.file !== 'string' || !isSafeRelativeEntry(desc.file))) {
          issues.push(`Invalid action file for "${name}"`)
        }
        if (desc.requiresApproval !== undefined && typeof desc.requiresApproval !== 'boolean') {
          issues.push(`requiresApproval for action "${name}" must be boolean`)
        }
        if (desc.timeoutMs !== undefined && (typeof desc.timeoutMs !== 'number' || !Number.isInteger(desc.timeoutMs) || desc.timeoutMs <= 0 || desc.timeoutMs > 60_000)) {
          issues.push(`timeoutMs for action "${name}" must be integer in (0, 60000]`)
        }
      }
    }
  }

  if (raw.mergeableFields !== undefined) {
    if (!isPlainObject(raw.mergeableFields) || hasForbiddenOwnKeys(raw.mergeableFields)) {
      issues.push('mergeableFields must be a plain object')
    } else {
      for (const [col, fields] of Object.entries(raw.mergeableFields)) {
        if (!isSafeName(col) || !Array.isArray(fields) || !fields.every(f => typeof f === 'string' && isSafeName(f))) {
          issues.push(`Invalid mergeableFields entry for "${col}"`)
        }
      }
    }
  }

  if (raw.abused !== undefined && typeof raw.abused !== 'boolean') {
    issues.push('abused must be a boolean')
  }

  if (raw.abuseInfo !== undefined) {
    if (!isPlainObject(raw.abuseInfo) || hasForbiddenOwnKeys(raw.abuseInfo) || typeof raw.abuseInfo.flagged !== 'boolean') {
      issues.push('abuseInfo must be a plain object with boolean flagged')
    }
  }

  if (raw.metadata !== undefined) {
    if (!isPlainObject(raw.metadata) || hasForbiddenOwnKeys(raw.metadata)) {
      issues.push('metadata must be a plain object')
    } else {
      for (const strKey of ['name', 'description', 'author', 'publisherId', 'privacyPolicyUrl', 'reportAbuseChannel', 'ageRating', 'category'] as const) {
        const val = raw.metadata[strKey]
        if (val !== undefined && (typeof val !== 'string' || val.length > 1024)) {
          issues.push(`metadata.${strKey} must be a string <= 1024 chars`)
        }
      }
      if (raw.metadata.privacyPolicyUrl !== undefined && typeof raw.metadata.privacyPolicyUrl === 'string') {
        if (!/^https:\/\/\S+$/i.test(raw.metadata.privacyPolicyUrl)) {
          issues.push('metadata.privacyPolicyUrl must use https://')
        }
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      degraded: false,
      message: issues.join('; '),
      issues,
    }
  }

  const manifest: AppManifest = structuredClone(raw as AppManifest)
  return { ok: true, manifest, degraded: false }
}

/**
 * Parses and returns a validated AppManifest, throwing UnsupportedSdkVersionError for higher sdkVersion
 * or InvalidManifestError for malformed manifests.
 */
export function parseAppManifest(
  raw: unknown,
  options?: { maxSupportedSdkVersion?: number; minSupportedSdkVersion?: number },
): AppManifest {
  const result = validateAppManifest(raw, options)
  if (result.ok) return result.manifest
  if (result.code === 'UNSUPPORTED_SDK_VERSION') {
    throw new UnsupportedSdkVersionError(result.requiredSdkVersion, result.supportedSdkVersion)
  }
  throw new InvalidManifestError(result.issues)
}

/**
 * Checks whether a validated manifest is permitted to launch (enforcing Apple 4.7 abuse kill-switch).
 */
export function canLaunchManifest(manifest: AppManifest): { allowed: true } | { allowed: false; reason: 'abused'; detail: string } {
  if (manifest.abused === true || manifest.abuseInfo?.flagged === true || manifest.abuseInfo?.status === 'suspended') {
    return {
      allowed: false,
      reason: 'abused',
      detail: manifest.abuseInfo?.reason || 'This app has been disabled due to an abuse or policy report.',
    }
  }
  return { allowed: true }
}

/**
 * Extracts the 5-ID AppIdentity from a manifest plus runtime installation binding.
 */
export function extractAppIdentity(manifest: AppManifest, fallbackInstallationId?: string): AppIdentity {
  const installationId = manifest.installationId ?? fallbackInstallationId
  if (!installationId) throw new Error('installationId is required to form AppIdentity')
  return {
    appId: manifest.appId,
    releaseId: manifest.releaseId,
    installationId,
    ...(manifest.spaceId ? { spaceId: manifest.spaceId } : {}),
    ...(manifest.draftId ? { draftId: manifest.draftId } : {}),
  }
}
