import * as z from 'zod/mini'
import { applyRecordUpdate, LEGACY_LIST_MAX_BYTES, LEGACY_LIST_MAX_RECORDS } from '../../app-sdk/sdk.ts'
import { checkKey, checkSize, encodeState, maxDepth, WidgetError } from '../widgets/engine.ts'
import { projectLimits, type ProjectCall, type ProjectData } from './contract.ts'
import { access, notifyData, ProjectConflict } from './storage.ts'
import { functionName, plainObject, relativePath, safeName } from './validate.ts'

const tooLarge = '工程数据超过大小限制。'
const invalid = '工程数据必须是有效的 JSON。'
const utf8Encoder = new TextEncoder()
const name = z.string().check(z.maxLength(512), z.regex(/\S/), z.refine(safeName))
const path = z.string().check(z.refine(relativePath))
const state = z.custom<Record<string, unknown>>(plainObject)
const listOptionsSchema = z.strictObject({
  limit: z.optional(z.int().check(z.positive(), z.lte(LEGACY_LIST_MAX_RECORDS))),
  cursor: z.optional(z.string().check(z.maxLength(512))),
  prefix: z.optional(z.string().check(z.maxLength(512))),
})
const updateOptionsSchema = z.strictObject({
  replace: z.optional(z.boolean()),
  expectedVersion: z.optional(z.int().check(z.positive())),
})
const batchOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('insert'), collection: name, id: z.optional(name), body: z.unknown() }),
  z.strictObject({ op: z.literal('put'), collection: name, id: name, body: z.unknown() }),
  z.strictObject({ op: z.literal('update'), collection: name, id: name, patch: z.unknown(), replace: z.optional(z.boolean()), expectedVersion: z.optional(z.int().check(z.positive())) }),
  z.strictObject({ op: z.literal('delete'), collection: name, id: name }),
])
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
  z.strictObject({ op: z.literal('app.db.get'), args: z.tuple([name, name]) }),
  z.strictObject({ op: z.literal('app.db.list'), args: z.union([z.tuple([name]), z.tuple([name, listOptionsSchema])]) }),
  z.strictObject({ op: z.literal('app.db.insert'), args: z.union([z.tuple([name, z.unknown()]), z.tuple([name, name, z.unknown()])]) }),
  z.strictObject({ op: z.literal('app.db.put'), args: z.tuple([name, name, z.unknown()]) }),
  z.strictObject({ op: z.literal('app.db.update'), args: z.union([z.tuple([name, name, z.unknown()]), z.tuple([name, name, z.unknown(), updateOptionsSchema])]) }),
  z.strictObject({ op: z.literal('app.db.delete'), args: z.tuple([name, name]) }),
  z.strictObject({ op: z.literal('app.db.batch'), args: z.tuple([z.array(batchOpSchema)]) }),
  z.strictObject({ op: z.literal('app.files.list'), args: z.union([z.tuple([]), z.tuple([z.string().check(z.maxLength(512))])]) }),
  z.strictObject({ op: z.literal('app.files.read'), args: z.tuple([path]) }),
  z.strictObject({ op: z.literal('app.files.write'), args: z.tuple([path, z.string()]) }),
  z.strictObject({ op: z.literal('app.files.remove'), args: z.tuple([path]) }),
])

function toAppRecord(collection: string, id: string, body: unknown) {
  const now = Date.now()
  return { id, collection, body, version: 1, createdAt: now, updatedAt: now }
}

function generateRecordId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return 'rec_' + globalThis.crypto.randomUUID()
  return 'rec_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
}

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
    case 'db.list': {
      const entries = Object.entries(data.tables[args[0]] ?? {})
      const result: Array<{ key: string; value: unknown }> = []
      let bytes = 2
      for (const [key, value] of entries) {
        if (result.length >= LEGACY_LIST_MAX_RECORDS) break
        const row = { key, value }
        const rowBytes = utf8Encoder.encode(JSON.stringify(row)).byteLength + (result.length ? 1 : 0)
        if (bytes + rowBytes > LEGACY_LIST_MAX_BYTES) break
        bytes += rowBytes
        result.push(row)
      }
      return result
    }
    case 'app.db.get': {
      const [collection, id] = args
      const rows = data.tables[collection]
      if (!rows || !Object.hasOwn(rows, id)) return null
      return toAppRecord(collection, id, rows[id])
    }
    case 'app.db.list': {
      const [collection, options] = args
      const limit = Math.max(1, Math.min(options?.limit ?? 100, LEGACY_LIST_MAX_RECORDS))
      const rows = Object.entries(data.tables[collection] ?? {})
        .filter(([key]) => !options?.prefix || key.startsWith(options.prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      let start = 0
      if (options?.cursor !== undefined) {
        start = rows.findIndex(([key]) => key > options.cursor!)
        if (start === -1) return { items: [], nextCursor: null, truncated: false }
      }
      const items = []
      let bytes = 2
      let idx = start
      let hitCap = false
      while (idx < rows.length && items.length < limit) {
        const [id, body] = rows[idx]
        const rec = toAppRecord(collection, id, body)
        const recBytes = utf8Encoder.encode(JSON.stringify(rec)).byteLength + (items.length ? 1 : 0)
        if (bytes + recBytes > LEGACY_LIST_MAX_BYTES) {
          hitCap = true
          break
        }
        bytes += recBytes
        items.push(rec)
        idx++
      }
      const hasMore = idx < rows.length
      return { items, nextCursor: hasMore && items.length ? items[items.length - 1].id : null, truncated: hasMore || hitCap }
    }
    case 'app.db.insert': {
      const collection = args[0]
      const id = args.length === 3 ? args[1] : generateRecordId()
      const body = args.length === 3 ? args[2] : args[1]
      data.tables[collection] ??= {}
      if (Object.hasOwn(data.tables[collection], id)) throw new WidgetError('记录已存在。')
      data.tables[collection][id] = body
      return toAppRecord(collection, id, body)
    }
    case 'app.db.put': {
      const [collection, id, body] = args
      data.tables[collection] ??= {}
      data.tables[collection][id] = body
      return toAppRecord(collection, id, body)
    }
    case 'app.db.update': {
      const [collection, id, patch, options] = args
      const rows = data.tables[collection]
      if (!rows || !Object.hasOwn(rows, id)) throw new WidgetError('记录不存在。')
      const next = applyRecordUpdate(rows[id], patch, options)
      rows[id] = next
      return toAppRecord(collection, id, next)
    }
    case 'app.db.delete': {
      const [collection, id] = args
      const rows = data.tables[collection]
      if (!rows || !Object.hasOwn(rows, id)) return false
      delete rows[id]
      if (!Object.keys(rows).length) delete data.tables[collection]
      return true
    }
    case 'app.db.batch': {
      const [ops] = args
      if (ops.length > 200) throw new WidgetError('批量操作数量超过限制。')
      const results: Array<unknown> = []
      for (const item of ops) {
        if (item.op === 'insert') {
          const id = item.id ?? generateRecordId()
          data.tables[item.collection] ??= {}
          if (Object.hasOwn(data.tables[item.collection], id)) throw new WidgetError('记录已存在。')
          data.tables[item.collection][id] = item.body
          results.push(toAppRecord(item.collection, id, item.body))
        } else if (item.op === 'put') {
          data.tables[item.collection] ??= {}
          data.tables[item.collection][item.id] = item.body
          results.push(toAppRecord(item.collection, item.id, item.body))
        } else if (item.op === 'update') {
          const rows = data.tables[item.collection]
          if (!rows || !Object.hasOwn(rows, item.id)) throw new WidgetError('记录不存在。')
          const next = applyRecordUpdate(rows[item.id], item.patch, { replace: item.replace, expectedVersion: item.expectedVersion })
          rows[item.id] = next
          results.push(toAppRecord(item.collection, item.id, next))
        } else if (item.op === 'delete') {
          const rows = data.tables[item.collection]
          if (!rows || !Object.hasOwn(rows, item.id)) results.push(false)
          else {
            delete rows[item.id]
            if (!Object.keys(rows).length) delete data.tables[item.collection]
            results.push(true)
          }
        }
      }
      return { results }
    }
    case 'files.read':
    case 'app.files.read':
      return data.files[args[0]] ?? null
    case 'files.write':
    case 'app.files.write':
      data.files[args[0]] = args[1]
      break
    case 'files.remove':
    case 'app.files.remove':
      delete data.files[args[0]]
      break
    case 'files.list': return Object.keys(data.files)
    case 'app.files.list': {
      const prefix = args[0]
      const names = Object.keys(data.files)
      return prefix ? names.filter(file => file.startsWith(prefix)) : names
    }
  }
  return null
}

function parseCall(input: ProjectCall) {
  const parsed = command.safeParse(JSON.parse(encode(input)))
  if (!parsed.success) throw new Error('工程数据操作或参数无效。')
  const call = parsed.data
  const writing = [
    'state.set', 'db.put', 'db.delete', 'files.write', 'files.remove',
    'app.db.insert', 'app.db.put', 'app.db.update', 'app.db.delete', 'app.db.batch',
    'app.files.write', 'app.files.remove',
  ].includes(call.op)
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
