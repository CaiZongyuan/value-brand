import * as z from 'zod/mini'
import { checkKey, checkSize, encodeState, maxDepth, WidgetError } from '../widgets/engine.ts'
import { projectLimits, type ProjectCall, type ProjectData } from './contract.ts'
import { access, notifyData, ProjectConflict } from './storage.ts'
import { functionName, plainObject, relativePath, safeName } from './validate.ts'

const tooLarge = '工程数据超过大小限制。'
const invalid = '工程数据必须是有效的 JSON。'
const name = z.string().check(z.maxLength(512), z.regex(/\S/), z.refine(safeName))
const path = z.string().check(z.refine(relativePath))
const state = z.custom<Record<string, unknown>>(plainObject)
const dataSchema = z.strictObject({
  state,
  tables: z.record(name, z.record(name, z.unknown())),
  files: z.record(path, z.string()),
  functions: z.optional(z.record(z.string().check(z.refine(functionName)), state)),
})
const storedSchema = z.strictObject({
  generation: z.int().check(z.positive()), value: z.unknown(), localFunctions: z.optional(z.boolean()),
})

// Bound expanded size before serialization, including repeated references in a structured-cloned graph.
function encode(value: unknown) {
  let remaining: number = projectLimits.dataBytes
  function visit(item: unknown, depth: number) {
    if (depth > maxDepth) throw new WidgetError('工程数据层级过深。')
    remaining -= typeof item === 'string' ? item.length + 2 : 1
    if (remaining < 0) throw new WidgetError(tooLarge)
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || Number.isFinite(item)) return
    const array = Array.isArray(item)
    if (!array && !plainObject(item)) throw new WidgetError(invalid)
    if (array && Object.getPrototypeOf(item) !== Array.prototype) throw new WidgetError(invalid)
    const keys = Reflect.ownKeys(item)
    if (array && keys.length !== item.length + 1) throw new WidgetError(invalid)
    for (const [index, key] of keys.entries()) {
      if (array && key === 'length') continue
      if (array && key !== String(index)) throw new WidgetError(invalid)
      const field = Object.getOwnPropertyDescriptor(item, key)
      if (typeof key !== 'string' || !field?.enumerable || !('value' in field)) throw new WidgetError(invalid)
      checkKey(key)
      if (!array) remaining -= key.length + 3
      visit(field.value, depth + 1)
    }
  }
  visit(value, 0)
  const raw = JSON.stringify(value)
  checkSize(raw, projectLimits.dataBytes, tooLarge)
  return raw
}

export function emptyData(): ProjectData {
  return { state: {}, tables: {}, files: {} }
}

export function parseData(input: unknown): ProjectData {
  // Pending writes must own their nested state and table values, even before storage opens.
  const parsed = dataSchema.parse(JSON.parse(encode(input)))
  for (const db of Object.values(parsed.functions ?? {})) encodeState(db)
  return parsed
}

function storedEnvelope(raw: unknown) {
  if (raw === undefined) throw new ProjectConflict()
  return storedSchema.parse(raw)
}

// Approval checks need the installation identity without re-encoding all private data.
export function storedGeneration(raw: unknown) {
  return storedEnvelope(raw).generation
}

export function storedData(raw: unknown) {
  const { generation, value, localFunctions } = storedEnvelope(raw)
  return { generation, value: parseData(value), localFunctions }
}

const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('state.get'), args: z.tuple([]) }),
  z.strictObject({ op: z.literal('state.set'), args: z.tuple([state]) }),
  z.strictObject({ op: z.literal('db.get'), args: z.tuple([name, name]) }),
  z.strictObject({ op: z.literal('db.put'), args: z.tuple([name, name, z.unknown()]) }),
  z.strictObject({ op: z.literal('db.delete'), args: z.tuple([name, name]) }),
  z.strictObject({ op: z.literal('db.list'), args: z.tuple([name]) }),
  z.strictObject({ op: z.literal('files.read'), args: z.tuple([path]) }),
  z.strictObject({ op: z.literal('files.write'), args: z.tuple([path, z.string()]) }),
  z.strictObject({ op: z.literal('files.remove'), args: z.tuple([path]) }),
  z.strictObject({ op: z.literal('files.list'), args: z.tuple([]) }),
])

function execute(data: ProjectData, { op, args }: z.infer<typeof command>) {
  switch (op) {
    case 'state.get': return data.state
    case 'state.set':
      data.state = args[0]
      break
    case 'db.get': return data.tables[args[0]]?.[args[1]] ?? null
    case 'db.put': {
      const [table, key, value] = args
      data.tables[table] ??= {}
      data.tables[table][key] = value
      break
    }
    case 'db.delete': {
      const [table, key] = args
      const rows = data.tables[table]
      if (rows) {
        delete rows[key]
        if (!Object.keys(rows).length) delete data.tables[table]
      }
      break
    }
    case 'db.list': return Object.entries(data.tables[args[0]] ?? {}).map(([key, value]) => ({ key, value }))
    case 'files.read': return data.files[args[0]] ?? null
    case 'files.write':
      data.files[args[0]] = args[1]
      break
    case 'files.remove':
      delete data.files[args[0]]
      break
    case 'files.list': return Object.keys(data.files)
  }
  return null
}

function parseCall(input: ProjectCall) {
  const parsed = command.safeParse(JSON.parse(encode(input)))
  if (!parsed.success) throw new Error('工程数据操作或参数无效。')
  const call = parsed.data
  const writing = ['state.set', 'db.put', 'db.delete', 'files.write', 'files.remove'].includes(call.op)
  return { call, writing }
}

export function createPreviewData(onWrite?: (data: ProjectData) => void, initial?: ProjectData) {
  let memory = JSON.stringify(initial === undefined ? emptyData() : parseData(initial))
  const read = (): ProjectData => JSON.parse(memory)
  function commit(draft: ProjectData) {
    const next = encode(draft)
    onWrite?.(draft)
    memory = next
  }
  return {
    async call(input: ProjectCall) {
      const { call, writing } = parseCall(input)
      const draft = read()
      const result = execute(draft, call)
      if (writing) commit(draft)
      return result
    },
    functionState(name: string) { return read().functions?.[name] ?? {} },
    saveFunction(name: string, db: Record<string, unknown>) {
      // A page write can complete while the function worker is running.
      const draft = read()
      draft.functions ??= {}
      draft.functions[name] = db
      commit(parseData(draft))
    },
  }
}

export function createProjectData(scope: string, id: string, preview: boolean, onWrite?: (data: ProjectData) => void,
  initial?: ProjectData): (call: ProjectCall) => Promise<unknown> {
  if (preview) return createPreviewData(onWrite, initial).call
  return createInstalledData(scope, id)
}

export function createInstalledData(scope: string, id: string, check?: (record: unknown, generation: number) => void) {
  let generation: number | undefined
  return async (input: ProjectCall) => {
    const { call, writing } = parseCall(input)
    const mode = writing ? 'readwrite' : 'readonly'
    const result = await access(scope, id, mode, check ? ['record', 'data'] : ['data'], ({ record, data }, write) => {
      const current = storedData(data)
      check?.(record, current.generation)
      // An open frame belongs to the original installation even if the same id is created again.
      generation ??= current.generation
      if (generation !== current.generation) throw new ProjectConflict()
      const result = execute(current.value, call)
      if (writing) {
        encode(current.value)
        write({ data: current })
      }
      return result
    })
    if (writing) notifyData(scope, id)
    return result
  }
}
