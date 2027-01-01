import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { compileProject, disposeCompilerWorker, type CompileReply, type CompileRequest, type PackageSource } from './compiler.ts'
import type { Project } from './contract.ts'

// Build the actual client entry even when a host screen hasn't imported it yet.
// Run the emitted worker with no nested Worker, Node APIs or external network.
let workerCode: string
let location: URL
let loadAsset: (url: string) => Promise<Response>
beforeAll(async () => {
  const result = await build({
    root: 'apps/web', logLevel: 'silent',
    build: {
      write: false,
      rollupOptions: { input: resolve('packages/light-apps/projects/compiler.ts'), preserveEntrySignatures: 'strict' },
    },
  })
  if (!('output' in result)) throw new Error('Missing Vite output')
  const worker = result.output.find(file => file.fileName.includes('compiler.worker-'))
  const wasm = result.output.find(file => file.fileName.endsWith('.wasm'))
  if (worker?.type !== 'asset' || wasm?.type !== 'asset') throw new Error('Missing compiler assets')
  workerCode = String(worker.source)
  const bytes = Buffer.from(wasm.source)
  location = new URL('app://localhost/' + worker.fileName)
  loadAsset = async url => {
    expect(url).toBe('app://localhost/' + wasm.fileName)
    return new Response(bytes)
  }
})

const terminate = vi.fn()
const fetch = vi.fn((url: string) => loadAsset(url))
let workerInstantiations = 0
class LocalWorker {
  terminate = terminate
  onmessage!: (event: { data: CompileReply }) => void
  private readonly scope: {
    location: URL
    URL: typeof URL
    WebAssembly: typeof WebAssembly
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    TextDecoder: typeof TextDecoder
    TextEncoder: typeof TextEncoder
    crypto: typeof crypto
    Uint8Array: typeof Uint8Array
    performance: typeof performance
    fetch: typeof fetch
    onmessage: (event: { data: CompileRequest }) => Promise<void>
    postMessage: (reply: CompileReply) => void
  }
  constructor() {
    workerInstantiations++
    const scope = {
      location, URL, WebAssembly, setTimeout, clearTimeout, TextDecoder, TextEncoder, crypto, Uint8Array, performance, fetch,
      onmessage: async (_event: { data: CompileRequest }) => {},
      postMessage: (reply: CompileReply) => this.onmessage?.({ data: structuredClone(reply) }),
    }
    this.scope = scope
    runInNewContext(workerCode, { ...scope, self: scope }, { contextCodeGeneration: { strings: false, wasm: true } })
  }
  postMessage(data: CompileRequest) {
    void this.scope.onmessage({ data: structuredClone(data) })
  }
}

beforeEach(() => {
  workerInstantiations = 0
  vi.clearAllMocks()
  vi.stubGlobal('Worker', LocalWorker)
})

afterEach(() => {
  disposeCompilerWorker()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function project(kind: 'web' | 'react', files: Project['files'], dependencies: Project['dependencies'] = {}): Project {
  return {
    kind, files, dependencies, entry: kind === 'web' ? 'index.html' : 'src/main.tsx',
    format: 1, functions: {}, title: '旅行</title><script>bad()</script>', tests: [],
  }
}

const signal = new AbortController().signal

test('static HTML uses no WASM, and classic scripts share globals after local styles and scripts are inlined', async () => {
  await compileProject(project('web', { 'index.html': '<h1>离线</h1>' }), { signal })
  expect(fetch).not.toHaveBeenCalled()
  expect(workerInstantiations).toBe(0)
  const { html } = await compileProject(project('web', {
    'index.html': `<!doctype html><link media="screen" href="./styles/app.css" rel="stylesheet">
      <style>output { padding: 5px }</style><script defer src="js/report.js"></script>
      <template><script defer src="js/inert.js"></script></template>
      <output></output><script>function label() { return '合计' }</script>`,
    'styles/app.css': '@import "../reset.css"; output:before { content: "</StYle><script>bad()</script>" }',
    'reset.css': 'body { margin: 0 }',
    'js/report.js': 'document.querySelector("output").textContent = label() + "</ScRipT><script>bad()</script>"',
    'js/inert.js': 'throw Error("template")',
  }), { signal })
  expect(fetch).toHaveBeenCalledOnce()
  expect(workerInstantiations).toBe(1)
  expect(terminate).not.toHaveBeenCalled()
  expect(html).not.toMatch(/<link|\bsrc=|@import/i)
  expect(html).toContain('margin:0')
  expect(html).toContain('padding:5px')
  expect(html).toMatch(/<template><script[^>]*>throw/)
  const window = new Window()
  try {
    const { document } = window
    document.write(html)
    expect(document.scripts).toHaveLength(2)
    expect(document.querySelector('style')?.media).toBe('screen')
    runInNewContext(Array.from(document.scripts, script => script.textContent).join('\n'), { document })
    expect(document.querySelector('output')?.textContent).toBe('合计</ScRipT><script>bad()</script>')
  } finally {
    await window.happyDOM.close()
  }
})

test('TSX entry mounts once with shared React hooks, automatic JSX, nested imports, JSON and CSS', async () => {
  const { html, lock } = await compileProject(project('react', {
    'src/main.tsx': `import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { Counter } from './components'
      createRoot(document.getElementById('root')!).render(<React.Fragment><Counter /></React.Fragment>)`,
    'src/components/index.ts': 'export { Counter } from "./Counter.js"',
    'src/components/Counter.tsx': `import { useState } from 'react'
      import data from '../data.json'
      import './counter.css'
      export function Counter() {
        const [n, set] = useState<number>(data.start)
        return <button onClick={() => set(n + 1)}>{data.label} {n}</button>
      }`,
    'src/data.json': JSON.stringify({ start: 2, label: '</script><script>bad()</script>' }),
    'src/components/counter.css': 'button { font-weight: 600 }',
  }), { signal })
  expect(lock).toEqual({})
  expect(html).toContain('font-weight:600')
  const window = new Window()
  try {
    const { document } = window
    document.write(html)
    expect(document.scripts).toHaveLength(1)
    runInNewContext(document.scripts[0].textContent, { document, window, queueMicrotask, setTimeout, clearTimeout })
    const button = () => document.getElementById('root')?.querySelector('button')
    await vi.waitFor(() => expect(button()?.textContent).toBe('</script><script>bad()</script> 2'))
    button()!.click()
    await vi.waitFor(() => expect(button()?.textContent).toBe('</script><script>bad()</script> 3'))
  } finally {
    await window.happyDOM.close()
  }
})

const packages: Record<string, PackageSource> = {
  '@demo/total': {
    entry: './dist/main.cjs', version: '2.1.0', integrity: 'sha512-total',
    files: {
      'dist/main.cjs': 'module.exports = require("../math") + require("units/int")',
      'math/index.js': 'module.exports = 3',
      'package.json': '{"scripts":{"postinstall":"exit 1"}}',
    },
  },
  units: {
    entry: 'int.js', version: '1.0.0', integrity: 'sha512-units',
    files: { 'int.js': 'module.exports = 4', 'style.css': 'body { padding: 3px }' },
  },
  unused: { entry: 'bad.js', version: '1.0.0', integrity: 'sha512-unused', files: { 'bad.js': 'throw Error()' } },
}

test('a web module resolves declared scoped packages and subpaths, locking only used sources', async () => {
  const app = project('web', {
    'index.html': '<script type="module">import "./src/report.js"</script>',
    'src/report.js': 'import n from "@demo/total"; window.total = n',
  }, { '@demo/total': '2.1.0', units: '1.0.0', unused: '1.0.0' })
  const { html, lock } = await compileProject(app, { signal, packages })
  expect(lock).toEqual({
    '@demo/total': { version: '2.1.0', integrity: 'sha512-total' },
    units: { version: '1.0.0', integrity: 'sha512-units' },
  })
  const window = {}
  runInNewContext(html.match(/<script[^>]*>([\s\S]*)<\/script>/)![1], { window })
  expect(window).toEqual({ total: 7 })
  delete app.dependencies.units
  await expect(compileProject(app, { signal, packages })).rejects.toThrow(/main.cjs:1.*units\/int/)
})

test('classic require and CSS package imports resolve only within the supplied package root', async () => {
  const app = project('web', {
    'index.html': '<style>@import "units/style.css";</style><script>window.n = require("units")</script>',
    'private.js': 'module.exports = 7',
  }, { units: '1.0.0' })
  const { html } = await compileProject(app, { signal, packages })
  expect(html).toContain('padding:3px')
  expect(html).not.toContain('require("units")')
  const units = structuredClone(packages.units)
  units.files['int.js'] = 'module.exports = require("../private.js")'
  await expect(compileProject(app, { signal, packages: { units } })).rejects.toThrow(/int.js:1.*private.js/)
})

test('repeated references respect the UTF-8 output limit even for a small project', async () => {
  const app = project('web', {
    'index.html': '<script src="main.js"></script>'.repeat(18),
    'main.js': `window.label = "${'旅'.repeat(40_000)}"`,
  })
  await expect(compileProject(app, { signal })).rejects.toThrow(/过大/)
  disposeCompilerWorker()
  expect(terminate).toHaveBeenCalledOnce()
})

test.each([
  ['web', { 'index.html': '<main></main>\n<script src="//host/script.js"></script>' }, /index.html:2/],
  ['web', { 'index.html': '<script>\n\nconst a = ;</script>' }, /index.html:3/],
  ['web', { 'index.html': '<script>require("node:fs")</script>' }, /index.html:1.*node:fs/],
  ['web', { 'index.html': '<style>\n@import "https://host/style.css";</style>' }, /index.html:2/],
  ['react', { 'src/main.tsx': 'import "./bad"', 'src/bad.tsx': '\nconst x = ;' }, /src\/bad.tsx:2/],
  ['react', { 'src/main.tsx': '\nimport "../../package.json"' }, /src\/main.tsx:2/],
  ['react', { 'src/main.tsx': 'import "node:fs"' }, /src\/main.tsx:1/],
  ['react', { 'src/main.tsx': 'import("https://host/x.js")' }, /src\/main.tsx:1/],
  ['react', { 'src/main.tsx': 'import "./x.css"', 'src/x.css': 'p{background:url(//host/x)}' }, /src\/x.css:1/],
] as const)('rejects invalid or unavailable %s sources with a line number (%#)', async (kind, files, error) => {
  await expect(compileProject(project(kind, files), { signal })).rejects.toThrow(error)
})

test('pre-cancel, concurrent cancellation and timeout release only the affected workers', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('Worker', class { terminate = terminate; postMessage() {} })
  const app = project('web', { 'index.html': '' })
  const controller = new AbortController()
  const running = compileProject(app, controller)
  const stalled = compileProject(app, { signal })
  controller.abort()
  await expect(running).rejects.toMatchObject({ name: 'AbortError' })
  await expect(compileProject(app, controller)).rejects.toMatchObject({ name: 'AbortError' })
  expect(terminate).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(20_000)
  await expect(stalled).rejects.toMatchObject({ name: 'TimeoutError' })
  expect(terminate).toHaveBeenCalledTimes(2)
})
