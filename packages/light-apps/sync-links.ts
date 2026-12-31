import * as z from 'zod/mini'

const version = z.int().check(z.nonnegative())
const digest = z.string().check(z.regex(/^[a-f0-9]{64}$/))
const link = z.optional(z.strictObject({ version, digest, grant: version }))
export const links = z.strictObject({ project: link, data: link, development: link })
export type SyncLinks = z.infer<typeof links>
