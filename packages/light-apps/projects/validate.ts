import * as z from 'zod/mini'
import { projectLimits, type Project } from './contract.ts'

const encoder = new TextEncoder()

function fits(value: string, limit: number) {
  return value.length <= limit && encoder.encode(value).length <= limit
}

export function safeName(name: string) {
  return name !== '__proto__' && name !== 'prototype' && !Object.hasOwn(Object.prototype, name)
}

export function relativePath(path: string) {
  return path.length <= 512 && !/[\\:%?#\x00-\x1f\x7f]/.test(path) && path.split('/').every(part =>
    part.length > 0 && part === part.trim() && part !== '.' && part !== '..' && safeName(part))
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// Limit the collection before Zod walks its contents. Record parsing would otherwise drop __proto__.
function mapping<T extends z.ZodMiniType>(limit: number, key: (name: string) => boolean, value: T) {
  return z.pipe(z.custom<Record<string, unknown>>(input => {
    if (!plainObject(input)) return false
    const names = Reflect.ownKeys(input)
    return names.length <= limit && names.every(name => {
      if (typeof name !== 'string' || !safeName(name) || !key(name)) return false
      const field = Object.getOwnPropertyDescriptor(input, name)
      return field?.enumerable && 'value' in field
    })
  }), z.record(z.string(), value))
}

export function boundedArray<T extends z.ZodMiniType>(limit: number, item: T) {
  return z.pipe(z.custom<unknown[]>(input => Array.isArray(input) && input.length <= limit), z.array(item))
}

function packageName(name: string) {
  return name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
}

const exactVersion = z.string().check(z.refine(version => {
  if (version.length > 256) return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/.exec(version)
  return !!match && match.slice(1, 4).every(n => Number.isSafeInteger(Number(n))) &&
    !match[4]?.split('.').some(id => /^0\d+$/.test(id))
}))

export const lockSchema = mapping(projectLimits.dependencies, packageName, z.strictObject({
  version: exactVersion,
  integrity: z.string().check(z.regex(/^\S+$/), z.maxLength(512)),
}))

const step = z.strictObject({
  action: z.enum(['click', 'fill', 'expectText']),
  selector: z.string().check(z.regex(/\S/), z.maxLength(1024)),
  value: z.optional(z.string().check(z.maxLength(8192))),
}).check(z.refine(test => test.action === 'click' || typeof test.value === 'string'))

const path = z.string().check(z.refine(relativePath))
const extensions = { web: /\.html$/, react: /\.[jt]sx$/, plugin: /\.js$/ }
const source = z.string().check(z.refine(text => fits(text, projectLimits.fileBytes), { abort: true }))

export const functionName = (name: string) => safeName(name) && /^[$_\p{ID_Start}][$\p{ID_Continue}]{0,127}$/u.test(name)

export const draftSchema = z.strictObject({
  format: z.literal(1),
  kind: z.enum(['web', 'react', 'plugin']),
  title: z.string().check(z.regex(/\S/), z.maxLength(160)),
  entry: path,
  files: mapping(projectLimits.files, relativePath, source),
  dependencies: mapping(projectLimits.dependencies, packageName, exactVersion),
  functions: mapping(projectLimits.files, functionName,
    path.check(z.regex(/\.js$/))),
  tests: boundedArray(projectLimits.tests, step),
}).check(z.refine(project => extensions[project.kind].test(project.entry) &&
  fits(JSON.stringify(project), projectLimits.bytes)))

// An editor can save a draft before its entry or its functions have been written.
export const projectSchema = draftSchema.check(z.refine(project =>
  [project.entry, ...Object.values(project.functions)].every(file =>
    Object.hasOwn(project.files, file) && project.files[file].trim().length > 0)))

export function parseProject(raw: unknown): Project {
  const result = projectSchema.safeParse(raw)
  if (!result.success) throw new Error('工程格式、文件大小、入口、函数、依赖版本或测试步骤无效。')
  return result.data
}
