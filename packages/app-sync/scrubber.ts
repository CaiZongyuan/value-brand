import { isPlainObject } from '../app-sdk/index.ts'
import type { BlockedSecretFinding, BlockedSecretReason } from './types.ts'

/**
 * Private field names blocked before any record leaves local device to Personal Sync
 * or Shared DataSpace. Aligned with and extended from `packages/light-apps/projects/sync-contract.ts`.
 */
const PRIVATE_FIELD_REGEX =
  /^(?:(?:api|private|secret|access|model|signing|encryption)key|password|passwd|passphrase|authorization|bearer|(?:access|refresh|auth|session|api|device|provider|id|csrf|oauth|bearer)?token|credentials?|(?:client)?secrets?|cookies?|(?:plugin|device)?(?:permissions?|grants?|authorizations?))$/i

const ENV_FILE_KEY_REGEX = /(^|[\\/])\.env($|\.)/i

const ENV_PATH_VALUE_REGEX = /(^|[\\/])\.env($|\.[a-zA-Z0-9_.-]+$)/i

const EMBEDDED_SECRET_RULES: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'bearer_token', regex: /\bBearer\s+[\w.~+/=-]{6,}/i },
  { name: 'sk_api_key', regex: /\bsk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{12,}/ },
  { name: 'private_key_pem', regex: /-----BEGIN [\w ]*PRIVATE KEY-----/ },
  { name: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/ },
  { name: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: 'inline_credential_assignment',
    regex:
      /\b(?:password|passwd|api[_-]?key|secret[_-]?key|private[_-]?key|(?:access|refresh|auth|session|bearer)?[_-]?token|client[_-]?secret|plugin[_-]?grants?|credentials?)["']?\s*[:=]\s*["']?[^\s"',;}{]+/i,
  },
]

export class SecretScrubError extends Error {
  readonly code = 'SECRET_BLOCKED' as const
  readonly findings: BlockedSecretFinding[]

  constructor(findings: BlockedSecretFinding[], message?: string) {
    const summary = findings
      .slice(0, 3)
      .map(f => `${f.location}${f.fieldPath ? `.${f.fieldPath}` : ''} (${f.pattern})`)
      .join(', ')
    super(
      message ??
        `Sync blocked: detected ${findings.length} credential/secret finding(s) [${summary}]. Secrets cannot leave the local device.`,
    )
    this.name = 'SecretScrubError'
    this.findings = findings
  }
}

export type ScrubScanContext = {
  location?: string
  collection?: string
  recordId?: string
  filePath?: string
}

/**
 * Produces a redacted preview string so secret findings never leak raw credentials into logs or UI.
 */
export function redactSecretPreview(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 8) return '[REDACTED]'
  return `${trimmed.slice(0, 4)}…[REDACTED]`
}

function makeFinding(
  context: ScrubScanContext,
  fieldPath: string,
  reason: BlockedSecretReason,
  pattern: string,
  sample: string,
): BlockedSecretFinding {
  const location =
    context.location ??
    (context.filePath
      ? `file:${context.filePath}`
      : context.collection && context.recordId
        ? `${context.collection}/${context.recordId}`
        : 'payload')
  return {
    location,
    ...(context.collection ? { collection: context.collection } : {}),
    ...(context.recordId ? { recordId: context.recordId } : {}),
    ...(context.filePath ? { filePath: context.filePath } : {}),
    fieldPath,
    reason,
    pattern,
    redactedPreview: redactSecretPreview(sample),
  }
}

/**
 * Checks whether a single property key or filename represents a blocked private field or `.env` file.
 */
export function classifyBlockedKey(key: string): { reason: BlockedSecretReason; pattern: string } | null {
  if (ENV_FILE_KEY_REGEX.test(key)) {
    return { reason: 'env_file', pattern: '.env' }
  }
  const normalized = key.replace(/[-_ ]/g, '')
  if (PRIVATE_FIELD_REGEX.test(normalized)) {
    return { reason: 'private_field', pattern: key }
  }
  return null
}

/**
 * Scans any JSON-like value recursively for private field names, `.env` paths, and embedded secrets/credentials.
 */
export function scanValueForSecrets(
  value: unknown,
  context: ScrubScanContext = {},
): BlockedSecretFinding[] {
  const findings: BlockedSecretFinding[] = []
  const seen = new Set<object>()

  if (context.filePath && ENV_FILE_KEY_REGEX.test(context.filePath)) {
    findings.push(makeFinding(context, '', 'env_file', '.env', context.filePath))
  }

  function visit(node: unknown, path: string): void {
    if (typeof node === 'string') {
      if (ENV_PATH_VALUE_REGEX.test(node.trim())) {
        findings.push(makeFinding(context, path, 'env_file', '.env', node))
        return
      }
      for (const rule of EMBEDDED_SECRET_RULES) {
        const match = rule.regex.exec(node)
        if (match) {
          findings.push(makeFinding(context, path, 'embedded_secret', rule.name, match[0]))
        }
      }
      return
    }
    if (!node || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], path ? `${path}[${i}]` : `[${i}]`)
      }
      return
    }

    if (!isPlainObject(node)) return
    for (const [key, child] of Object.entries(node)) {
      const nextPath = path ? `${path}.${key}` : key
      const blockedKey = classifyBlockedKey(key)
      if (blockedKey) {
        findings.push(makeFinding(context, nextPath, blockedKey.reason, blockedKey.pattern, key))
        // Still skip recursing duplicate embedded checks only if child is trivial;
        // otherwise continue inspecting nested objects for additional findings.
        if (typeof child !== 'object' || child === null) continue
      }
      visit(child, nextPath)
    }
  }

  visit(value, '')
  return findings
}

/**
 * Scans a batch of records and optional files before promotion or outbound sync.
 */
export function scanRecordsForSecrets(
  records: ReadonlyArray<{ collection: string; id: string; body: unknown }>,
  files: ReadonlyArray<{ path: string; content: string }> = [],
): BlockedSecretFinding[] {
  const findings: BlockedSecretFinding[] = []
  for (const record of records) {
    findings.push(
      ...scanValueForSecrets(record.body, {
        collection: record.collection,
        recordId: record.id,
      }),
    )
  }
  for (const file of files) {
    findings.push(
      ...scanValueForSecrets(file.content, {
        filePath: file.path,
      }),
    )
  }
  return findings
}

export function hasSecrets(value: unknown, context?: ScrubScanContext): boolean {
  return scanValueForSecrets(value, context).length > 0
}

/**
 * Hard gate enforced before any record or action payload leaves the local device.
 * Throws `SecretScrubError` if any private field, `.env` reference, or embedded secret is detected.
 */
export function assertNoSecrets(value: unknown, context?: ScrubScanContext): void {
  const findings = scanValueForSecrets(value, context)
  if (findings.length > 0) {
    throw new SecretScrubError(findings)
  }
}
