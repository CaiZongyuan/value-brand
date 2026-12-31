import * as z from 'zod/mini'
import { projectLimits, type ProjectData } from './contract.ts'
import { parseData } from './data.ts'
import { content } from './store.ts'
import { plainObject } from './validate.ts'

export const syncPath = '/api/light-apps/project-sync'
export const functionPath = '/api/light-apps/functions'
export const parts = ['project', 'data', 'development'] as const
export type Part = typeof parts[number]
export const projectId = z.string().check(z.regex(/^[a-zA-Z0-9_:.-]{1,160}$/), z.refine(id => id !== '.' && id !== '..'))
const version = z.int().check(z.nonnegative())
const digest = z.string().check(z.regex(/^[a-f0-9]{64}$/))
const kind = z.enum(['web', 'react', 'plugin'])
const project = z.strictObject({ draft: content.draft, versions: content.versions })
const development = z.strictObject({ kind, prompt: content.prompt, turns: content.turns })
const data = z.strictObject({ kind, data: z.unknown() })
export type Snapshot = z.infer<typeof project> | z.infer<typeof development> | { kind: z.infer<typeof kind>; data: ProjectData }
const link = z.optional(z.strictObject({ version, digest, grant: version }))
export const links = z.strictObject({ project: link, data: link, development: link })
export type SyncLinks = z.infer<typeof links>
export const summary = z.strictObject({
  projectId, part: z.enum(parts), version, grant: version, updatedAt: version,
  digest: z.nullable(digest), title: z.nullable(z.string().check(z.maxLength(160))), bytes: version,
})
export type Summary = z.infer<typeof summary>
export const catalog = z.array(summary)
export const detail = z.strictObject({ version, grant: version, digest, value: z.unknown() })
export const confirmation = z.strictObject({ version, grant: version })
export const command = z.strictObject({
  requestId: z.string().check(z.regex(/^[a-zA-Z0-9_-]{16,80}$/)),
  version, action: z.enum(['start', 'update', 'pause', 'clear']), value: z.optional(z.unknown()),
}).check(z.refine(input => ['start', 'update'].includes(input.action) === Object.hasOwn(input, 'value')))
export type Action = z.infer<typeof command>['action']

const privateField = /^(?:(?:api|private|secret|access|model)key|password|passwd|authorization|bearer|(?:access|refresh|auth|session|api|device|provider)?token|credentials?|(?:client)?secrets?|cookies?|(?:plugin|device)?(?:permissions?|grants?|authorizations?))$/i
const embeddedSecret = /\bBearer\s+[\w.~-]+|\bsk-[a-zA-Z0-9_-]{12,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:password|api[_-]?key|(?:access|refresh|auth|session)?[_-]?token|client[_-]?secret|plugin[_-]?grants?|credentials?)["']?\s*[:=]\s*["']?[^\s"',;}]+/i

function checkPrivateFields(input: unknown): void {
  if (typeof input === 'string' && embeddedSecret.test(input)) throw new Error('同步内容含凭据。')
  if (Array.isArray(input)) return input.forEach(checkPrivateFields)
  if (!plainObject(input)) return
  for (const [key, value] of Object.entries(input)) {
    if (privateField.test(key.replace(/[-_ ]/g, '')) || /(^|\/)\.env($|\.)/i.test(key)) throw new Error('同步内容含凭据或授权。')
    checkPrivateFields(value)
  }
}

export function parseSnapshot(part: Part, raw: unknown): Snapshot {
  let value: Snapshot
  if (part === 'project') value = project.parse(raw)
  else if (part === 'data') {
    const parsed = data.parse(raw)
    value = { kind: parsed.kind, data: parseData(parsed.data) }
  } else value = development.parse(raw)
  checkPrivateFields(value)
  if (new TextEncoder().encode(JSON.stringify(value)).length > projectLimits.dataBytes) throw new Error('同步内容过大。')
  return value
}
