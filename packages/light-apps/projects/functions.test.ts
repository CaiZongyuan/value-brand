import { readFileSync } from 'node:fs'
import { afterEach, expect, test, vi } from 'vitest'
import { prepareFunction, type FunctionRequest } from './function-data.ts'
import { executeFunction } from './function-engine.ts'
import { runLocalFunction } from './functions.ts'

const wasm = readFileSync(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))
const counter = 'function handle(input, db) { db.count=(db.count||0)+1;return {count:db.count} }'
const run = (source: string, input: unknown = null) => executeFunction(wasm, prepareFunction(source, input, {}))

afterEach(() => vi.unstubAllGlobals())

test('runs the web worker with real WASM, takes a private snapshot and releases each worker', async () => {
  const scope = { onmessage: async (_: { data: FunctionRequest }) => {}, postMessage: (_: unknown) => {} }
  const terminate = vi.fn()
  vi.stubGlobal('self', scope)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(wasm)))
  await import('./function-web.worker.ts')
  vi.stubGlobal('Worker', class {
    terminate = terminate
    onmessage!: (event: { data: unknown }) => void
    postMessage(data: FunctionRequest) {
      scope.postMessage = reply => this.onmessage({ data: reply })
      void scope.onmessage({ data })
    }
  })
  const signal = new AbortController().signal
  const state = { count: 0 }
  const input = { values: [false, 4, '京都'] }
  const output = await runLocalFunction('function handle(i,db){ db.copy = i; i.values.push(null); return i.values }', input, state, signal)
  expect(output).toEqual({ result: [false, 4, '京都', null], db: { count: 0, copy: { values: [false, 4, '京都', null] } } })
  expect(input.values).toHaveLength(3)
  expect(state).toEqual({ count: 0 })
  const first = await runLocalFunction(counter, null, state, signal)
  expect(await runLocalFunction(counter, null, first.db, signal)).toEqual({ result: { count: 2 }, db: { count: 2 } })
  expect(terminate).toHaveBeenCalledTimes(3)
})

test('bounds local concurrency, handles abort before and during work, and kills a stuck worker', async () => {
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class { terminate = terminate; postMessage() {} })
  const controller = new AbortController()
  const run = () => runLocalFunction(counter, null, {}, controller.signal)
  const pending = run()
  await expect(run()).rejects.toThrow(/繁忙/)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
  const timeout = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  try {
    const stuck = runLocalFunction(counter, null, {}, new AbortController().signal)
    expect(clock).toHaveBeenCalledWith(5000)
    timeout.abort(new DOMException('stuck', 'TimeoutError'))
    await expect(stuck).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(terminate).toHaveBeenCalledTimes(2)
  } finally {
    clock.mockRestore()
  }
})

test('bounds JSON before serialization and rejects non-data properties without reading them', () => {
  const getter = vi.fn()
  const cycle: Record<string, unknown> = {}
  cycle.x = cycle
  const invalid = [undefined, Infinity, 1n, new Date(), cycle, Array(100), Object.defineProperty({}, 'x', { get: getter }),
    { ['__proto__']: {} }, '中'.repeat(24000)]
  for (const value of invalid) expect(() => prepareFunction(counter, value, {})).toThrow()
  expect(getter).not.toHaveBeenCalled()
  expect(() => prepareFunction(counter, 0, { data: 'x'.repeat(65536) })).toThrow()
  expect(() => prepareFunction('中'.repeat(45000), 0, {})).toThrow()
})

test('exposes no host capabilities and captures pristine serialization in a fresh VM', async () => {
  const names = ['fetch', 'XMLHttpRequest', 'WebSocket', 'console', 'window', 'navigator', 'document', 'postMessage', 'self',
    'localStorage', 'indexedDB', 'process', 'require', 'module', 'Buffer', 'Deno', 'Capacitor', 'WebAssembly', 'Worker',
    'setTimeout', 'queueMicrotask', 'Function', 'eval', 'Proxy', 'Date', 'performance', 'globalSecret']
  const source = `function handle(input, db) {
    const exposed = input.filter(key => key in globalThis)
    globalThis.globalSecret = 1
    JSON.stringify = () => '{}'
    Object.keys = () => []
    db.exposed = exposed
    return [typeof (() => {}).constructor, exposed]
  }`
  for (let i = 0; i < 2; i++) {
    expect(await run(source, names)).toEqual({ result: ['undefined', []], db: { exposed: [] } })
  }
  for (const source of ['async function handle(){return 1}', 'function* handle(){}', 'function update(){}',
    'import fs from "node:fs";function handle(){return fs}', 'function handle(){void import("node:fs");return 1}',
    'function handle(){return fetch("https://example.test")}', 'function handle(){return process.env}',
    'function handle(){return require("node:fs")}', 'function handle(){throw new Error("private data")}']) {
    const output = await run(source)
    expect(output, source).toMatchObject({ status: 422 })
    expect(JSON.stringify(output)).not.toContain('private data')
  }
})

test('rejects lossy JSON, invalid state, runaway CPU, excessive memory, stack and oversized output', async () => {
  for (const body of ['return undefined', 'return NaN', 'return 1n', 'return new Set()', 'return {x:undefined}',
    'return {get x(){return 1}}', 'return {toJSON(){return 1}}', 'return Array(10)', 'db.x=db;return null',
    'db[Symbol()]=1;return 1', 'db.prototype=2;return 2', 'for (let i=0;i<60;i++) db.x=[db.x??null];return 1',
    'return "中".repeat(24000)', 'db.x="x".repeat(65536);return 1', 'return "x".repeat(16*1024*1024)', 'return handle()']) {
    expect(await run('function handle(input,db){' + body + '}'), body).toMatchObject({ status: 422 })
  }
  expect(await run('function handle(){while(true){}}')).toMatchObject({ status: 408 })
  expect(await run('function handle(input){return input}', 0)).toEqual({ result: 0, db: {} })
})
