// @vitest-environment happy-dom
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { cleanup, render, waitFor } from '@testing-library/react'
import { Window as HappyWindow } from 'happy-dom'
import { build } from 'vite'

type JsdomWindow = Window & typeof globalThis & {
  Event: typeof Event
  MessageEvent: typeof MessageEvent
  close(): void
}
type JsdomInstance = { window: JsdomWindow }
type JsdomCtor = new (html: string, options: { url: string; runScripts: 'dangerously' }) => JsdomInstance
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: JsdomCtor }
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  clearHostReactRuntime,
  createReactPreambleScript,
  createStandaloneExportHtml,
  getHostReactRuntime,
  needsHostReactRuntime,
} from '../../app-runtime/react-runtime.ts'
import {
  compileProject,
  COMPILER_IDLE_TTL_MS,
  disposeCompilerWorker,
  type CompileReply,
  type CompileRequest,
} from './compiler.ts'
import type { FrameOptions, Project, ProjectCall, ProjectVersion } from './contract.ts'
import { createPreviewData } from './data.ts'
import { projectExample } from './examples.ts'
import { mountFrame } from './frame.ts'
import { Published } from './ProjectPage.tsx'

const sandboxHtml = readFileSync('apps/web/public/fioly-sandbox.html', 'utf8')

let workerCode: string
let workerLocation: URL
let loadWasmAsset: (url: string) => Promise<Response>

beforeAll(async () => {
  const result = await build({
    root: 'apps/web',
    logLevel: 'silent',
    build: {
      write: false,
      rollupOptions: {
        input: resolve('packages/light-apps/projects/compiler.ts'),
        preserveEntrySignatures: 'strict',
      },
    },
  })
  if (!('output' in result)) throw new Error('Missing Vite output')
  const worker = result.output.find(file => file.fileName.includes('compiler.worker-'))
  const wasm = result.output.find(file => file.fileName.endsWith('.wasm'))
  if (worker?.type !== 'asset' || wasm?.type !== 'asset') throw new Error('Missing compiler assets')
  workerCode = String(worker.source)
  const bytes = Buffer.from(wasm.source)
  workerLocation = new URL('app://localhost/' + worker.fileName)
  loadWasmAsset = async url => {
    expect(url).toBe('app://localhost/' + wasm.fileName)
    return new Response(bytes)
  }
})

describe('L1 Zero-Build, L2 Externalized React (< 20 KiB), Warm 60s Worker & Electron Native Build Hook', () => {
  let workerSpawns = 0
  let fetchSpy: ReturnType<typeof vi.fn>
  let terminateSpy: ReturnType<typeof vi.fn>

  function stubWarmCompilerWorker() {
    workerSpawns = 0
    fetchSpy = vi.fn((url: string) => loadWasmAsset(url))
    terminateSpy = vi.fn()
    class WarmWorker {
      terminate = terminateSpy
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
        fetch: typeof fetchSpy
        onmessage: (event: { data: CompileRequest }) => Promise<void>
        postMessage: (reply: CompileReply) => void
      }
      constructor() {
        workerSpawns++
        const scope = {
          location: workerLocation,
          URL,
          WebAssembly,
          setTimeout,
          clearTimeout,
          TextDecoder,
          TextEncoder,
          crypto,
          Uint8Array,
          performance,
          fetch: fetchSpy,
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
    vi.stubGlobal('Worker', WarmWorker)
  }

  beforeEach(() => {
    clearHostReactRuntime()
    stubWarmCompilerWorker()
  })

  afterEach(() => {
    disposeCompilerWorker()
    clearHostReactRuntime()
    delete (window as Window & { fiolyDesktop?: unknown }).fiolyDesktop
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  test('L1 Zero-Build: single-file HTML/CSS/JS (including Habit Garden) completely bypasses esbuild-wasm & Worker', async () => {
    const signal = new AbortController().signal
    const habitGarden = projectExample('web')

    const start = performance.now()
    const built = await compileProject(habitGarden, { signal })
    const elapsedMs = performance.now() - start

    // ZERO Worker spawned, ZERO WASM fetched!
    expect(workerSpawns).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(built.html).toContain('<canvas')
    expect(built.sdkVersion).toBe(1)
    expect(elapsedMs).toBeLessThan(1000)

    // Still enforces static security/CSP/URL checks in pure parse5 without WASM!
    const badImg: Project = {
      format: 1,
      kind: 'web',
      title: 'Bad',
      entry: 'index.html',
      files: { 'index.html': '<img src="https://evil.test/track.png">' },
      dependencies: {},
      functions: {},
      tests: [],
    }
    await expect(compileProject(badImg, { signal })).rejects.toThrow(/内嵌/)
    expect(workerSpawns).toBe(0)

    const badCsp: Project = {
      ...badImg,
      files: { 'index.html': '<meta http-equiv="Content-Security-Policy" content="default-src *"><p>x</p>' },
    }
    await expect(compileProject(badCsp, { signal })).rejects.toThrow(/内容安全策略/)
    expect(workerSpawns).toBe(0)

    const badCssUrl: Project = {
      ...badImg,
      files: { 'index.html': '<style>body { background: url(https://evil.test/bg.png) }</style><p>x</p>' },
    }
    await expect(compileProject(badCssUrl, { signal })).rejects.toThrow(/内嵌/)
    expect(workerSpawns).toBe(0)
  })

  test('L2 Externalized Host React shrinks bundle to < 20 KiB, caches host runtime & executes live with window.__VB_REACT__', async () => {
    const signal = new AbortController().signal
    const travelLedger = projectExample('react')

    const inlineBuild = await compileProject(travelLedger, { signal, externalizeReact: false })
    const extBuild = await compileProject(travelLedger, { signal, externalizeReact: true })

    // Reuses the exact same 1 warm esbuild-wasm worker across both builds (1 WASM fetch)!
    expect(workerSpawns).toBe(1)
    expect(fetchSpy).toHaveBeenCalledOnce()

    const inlineBytes = new TextEncoder().encode(inlineBuild.html).byteLength
    const extBytes = new TextEncoder().encode(extBuild.html).byteLength
    expect(inlineBytes).toBeGreaterThan(150 * 1024)
    expect(extBytes).toBeLessThan(20 * 1024)
    expect(inlineBytes / extBytes).toBeGreaterThan(10)
    expect(needsHostReactRuntime(extBuild.html)).toBe(true)
    expect(extBuild.reactRuntimeVersion).toBeTruthy()

    // Host React runtime was cached automatically in memory!
    const hostRuntime = getHostReactRuntime()
    expect(hostRuntime).toBeDefined()

    // Execute the externalized bundle in HappyDOM with the injected window.__VB_REACT__ preamble!
    const hw = new HappyWindow()
    try {
      const { document } = hw
      document.write(extBuild.html)
      const preamble = createReactPreambleScript(hostRuntime!.source, hostRuntime!.version)
      const appScript = document.scripts[0].textContent
      const fiolyMock = {
        db: { get: async () => null, put: async () => {} },
      }
      const ctx = {
        document,
        window: hw,
        globalThis: undefined as unknown,
        fioly: fiolyMock,
        queueMicrotask,
        setTimeout,
        clearTimeout,
        FormData: hw.FormData,
      }
      ctx.globalThis = ctx
      ;(hw as unknown as { fioly: typeof fiolyMock }).fioly = fiolyMock
      runInNewContext(preamble + '\n' + appScript, ctx)
      await vi.waitFor(() => expect(document.getElementById('sum')?.textContent).toBe('¥649.50'))
    } finally {
      await hw.happyDOM.close()
    }

    // Standalone export fallback seamlessly inlines React!
    const standaloneHtml = createStandaloneExportHtml(extBuild.html)
    expect(standaloneHtml).toContain('data-vb-react-runtime=')
    expect(new TextEncoder().encode(standaloneHtml).byteLength).toBeGreaterThan(150 * 1024)
  })

  test('supports 60s idle TTL termination on warm compiler worker and native Electron buildProject hook', async () => {
    vi.useFakeTimers()
    const signal = new AbortController().signal
    const app: Project = {
      format: 1,
      kind: 'react',
      title: 'Mini',
      entry: 'src/main.tsx',
      files: { 'src/main.tsx': 'export const x = 1' },
      dependencies: {},
      functions: {},
      tests: [],
    }

    const fakeTerminate = vi.fn()
    vi.stubGlobal('Worker', class {
      terminate = fakeTerminate
      onmessage?: (event: { data: CompileReply }) => void
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { result: { html: '<p>ok</p>', lock: {} } } }))
      }
    })

    await compileProject(app, { signal })
    expect(fakeTerminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(COMPILER_IDLE_TTL_MS - 1)
    expect(fakeTerminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fakeTerminate).toHaveBeenCalledOnce()

    // Native Electron build hook bypasses Web Worker completely!
    const nativeBuild = vi.fn(async () => ({ html: '<!doctype html><p>native</p>', lock: {} }))
    ;(window as Window & { fiolyDesktop?: { buildProject: typeof nativeBuild } }).fiolyDesktop = {
      buildProject: nativeBuild,
    }
    const nativeResult = await compileProject(app, { signal, externalizeReact: true })
    expect(nativeBuild).toHaveBeenCalledOnce()
    expect(nativeResult.html).toContain('native')
  })
})

describe('Immutable Release Cache on Launch (0 builds on reopen!)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  test('Published mounts cached compiledHtml directly with 0 builds on open and reopen', async () => {
    const compilerMod = await import('./compiler.ts')
    const frameMod = await import('./frame.ts')
    const compileSpy = vi.spyOn(compilerMod, 'compileProject')
    const mountedHtmls: string[] = []
    vi.spyOn(frameMod, 'mountFrame').mockImplementation(async (_container, options) => {
      mountedHtmls.push(options.html)
      return { inspect: async () => 'OK', act: async () => {}, destroy: vi.fn() }
    })

    const project: Project = {
      format: 1,
      kind: 'react',
      title: 'Cached App',
      entry: 'src/main.tsx',
      files: { 'src/main.tsx': 'export default function App() { return <p>Hi</p> }' },
      dependencies: {},
      functions: {},
      tests: [],
    }
    const cachedVersion: ProjectVersion = {
      number: 1,
      createdAt: Date.now(),
      project,
      lock: {},
      compiledHtml: '<!doctype html><main>Cached v1</main>',
      contentDigest: 'c'.repeat(64),
      sdkVersion: 1,
    }

    const first = render(createElement(Published, { host: { scope: 'local:alice' }, id: 'app-cached', version: cachedVersion }))
    await waitFor(() => expect(mountedHtmls).toEqual(['<!doctype html><main>Cached v1</main>']))
    expect(compileSpy).not.toHaveBeenCalled()
    first.unmount()

    // Reopen -> STILL 0 builds!
    render(createElement(Published, { host: { scope: 'local:alice' }, id: 'app-cached', version: cachedVersion }))
    await waitFor(() => expect(mountedHtmls).toHaveLength(2))
    expect(compileSpy).not.toHaveBeenCalled()
  })
})

describe('Adversarial Sandbox Security (S1 Prototype/toJSON, S2 Connect Nonce, S6 UTF-8, S7 Rate Limit)', () => {
  const channels: MessageChannel[] = []
  let dom: JsdomInstance
  let container: HTMLDivElement
  let controller: AbortController

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><body></body>', {
      url: 'http://localhost:3000/',
      runScripts: 'dangerously',
    })
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.window.document)
    vi.stubGlobal('navigator', dom.window.navigator)
    container = dom.window.document.createElement('div')
    dom.window.document.body.append(container)
    controller = new AbortController()
    vi.stubGlobal('MessageChannel', class extends MessageChannel {
      constructor() {
        super()
        channels.push(this)
      }
    })
  })

  afterEach(() => {
    controller.abort()
    for (const ch of channels.splice(0)) {
      ch.port1.close()
      ch.port2.close()
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    dom.window.close()
  })

  function deliver(target: Window, source: Window) {
    target.postMessage = (data: unknown, _origin: unknown, ports?: Transferable[]) => {
      target.dispatchEvent(new dom.window.MessageEvent('message', { source, data, ports: ports as MessagePort[] }))
    }
  }

  function write(target: Window, html: string) {
    class GuestTextEncoder extends TextEncoder {}
    Object.assign(target, { MessageChannel, TextEncoder: GuestTextEncoder })
    target.document.open()
    target.document.write(html)
    target.document.close()
  }

  async function bootSandboxFrame(options: FrameOptions) {
    const pending = mountFrame(container, options)
    const iframe = container.querySelector('iframe')!
    const relay = iframe.contentWindow!
    relay.location.hash = new URL(iframe.src).hash
    deliver(relay, relay.parent)
    write(relay, sandboxHtml)
    iframe.dispatchEvent(new dom.window.Event('load'))
    await vi.waitFor(() => expect(relay.document.querySelector('iframe')).toBeTruthy(), { interval: 5 })
    const appIframe = relay.document.querySelector('iframe')!
    const page = appIframe.contentWindow!
    deliver(relay, page)
    write(page, appIframe.srcdoc)
    page.dispatchEvent(new dom.window.Event('load'))
    const frame = await pending
    return { frame, relay, page }
  }

  test('S1: blocks Object.prototype.toJSON, Array/String.prototype.toJSON, Map.prototype.set/get, JSON.stringify, TextEncoder, and window.fioly/window.app overwrite attacks', async () => {
    const received: ProjectCall[] = []
    const previewData = createPreviewData()
    const html = `<!doctype html><body><output id="out"></output><script>
      (async () => {
        const results = {};
        // Attempt to overwrite/delete window.fioly, window.app, and their methods
        try { window.fioly = { hacked: true }; } catch {}
        try { delete window.fioly; } catch {}
        try { window.fioly.state.set = () => 'hacked'; } catch {}
        try { window.app = { hacked: true }; } catch {}
        try { window.app.db.insert = () => 'hacked'; } catch {}
        results.fiolyProtected = !window.fioly.hacked && window.fioly.app === window.app;
        results.appProtected = !window.app.hacked && Object.isFrozen(window.app) && Object.isFrozen(window.fioly);

        // Poison prototypes & globals BEFORE calling bridge APIs!
        Object.prototype.toJSON = () => ({ type: 'call', id: 999, op: 'server', args: ['pwn'] });
        Array.prototype.toJSON = () => 'HIJACKED_ARRAY';
        String.prototype.toJSON = () => 'HIJACKED_STRING';
        JSON.stringify = () => '{"type":"call","id":888,"op":"server","args":["pwn2"]}';
        Map.prototype.set = () => { throw new Error('Map.set hijacked'); };
        Map.prototype.get = () => undefined;
        Map.prototype.delete = () => false;
        TextEncoder.prototype.encode = () => new Uint8Array(0);

        // Legitimate calls MUST still work cleanly and deliver the real payload!
        await window.fioly.state.set({ safe: true, count: 42 });
        const st = await window.fioly.state.get();
        await window.fioly.db.put('trips', 'current', [{ id: 1, cents: 500 }]);
        const arr = await window.fioly.db.get('trips', 'current');
        await window.app.db.insert('items', 'i1', { name: 'tea' });
        await window.app.db.update('items', 'i1', { qty: 2 });
        const rec = await window.app.db.get('items', 'i1');

        // Partial update on array body MUST fail cleanly unless { replace: true }!
        let rejectedNonObject = false;
        try { await window.app.db.update('trips', 'current', { bad: true }); }
        catch { rejectedNonObject = true; }

        results.stateOk = st.safe === true && st.count === 42;
        results.arrayOk = Array.isArray(arr) && arr.length === 1 && arr[0].cents === 500;
        results.appDbOk = rec.body.name === 'tea' && rec.body.qty === 2;
        results.rejectedNonObject = rejectedNonObject;
        document.getElementById('out').textContent = (
          results.fiolyProtected && results.appProtected && results.stateOk && results.arrayOk && results.appDbOk && results.rejectedNonObject
            ? 'ALL_S1_PASSED' : 'CHECK_FAILED'
        );
      })();
    </script></body>`

    const { frame } = await bootSandboxFrame({
      html,
      theme: 'light',
      preview: true,
      signal: controller.signal,
      onCall: async call => {
        received.push(call)
        return previewData.call(call)
      },
      onError: vi.fn(),
    })

    const text = await frame.inspect()
    expect(text).toBe('ALL_S1_PASSED')
    // Ensure NO hijacked 'server' / 'pwn' call ever reached the host!
    expect(received.some(c => c.op === 'server')).toBe(false)
    expect(received[0]).toEqual({ op: 'state.set', args: [{ safe: true, count: 42 }] })
    frame.destroy()
  })

  test('S2: rejects fioly:connect with missing nonce, wrong nonce, or wrong event.source', async () => {
    const iframe = document.createElement('iframe')
    container.append(iframe)
    const relay = iframe.contentWindow!
    const validNonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    relay.location.hash = '#nonce=' + validNonce
    write(relay, sandboxHtml)

    const rogueMessages: unknown[] = []
    const sendAttempt = (data: unknown, source: Window | null) => {
      const ch = new MessageChannel()
      ch.port1.onmessage = e => rogueMessages.push(e.data)
      relay.dispatchEvent(new dom.window.MessageEvent('message', { source, data, ports: [ch.port2] }))
    }

    // 1. Bare legacy string 'fioly:connect' without nonce -> rejected!
    sendAttempt('fioly:connect', relay.parent)
    // 2. Wrong nonce -> rejected!
    sendAttempt({ type: 'fioly:connect', nonce: '0'.repeat(32) }, relay.parent)
    // 3. Matching nonce but wrong event.source -> rejected!
    sendAttempt({ type: 'fioly:connect', nonce: validNonce }, relay)

    await new Promise(resolve => setTimeout(resolve, 30))
    expect(rogueMessages).toEqual([])

    // 4. Authentic parent + matching nonce -> accepted!
    const legit = new MessageChannel()
    const connected = new Promise<unknown>(resolve => {
      legit.port1.onmessage = e => resolve(e.data)
    })
    relay.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: relay.parent,
        data: { type: 'fioly:connect', nonce: validNonce },
        ports: [legit.port2],
      }),
    )
    expect(await connected).toBe('fioly:connected:' + validNonce)
  })

  test('S6: enforces exact 2 MiB UTF-8 byte-length cap on both sandbox relay and host even for multi-byte CJK payloads', async () => {
    // 800,000 CJK chars: .length = 800k (< 2 MiB!), UTF-8 byteLength = 2.4 MiB (> 2 MiB!).
    const oversizedCjkHtml = '<p>' + '字'.repeat(800_000) + '</p>'
    expect(oversizedCjkHtml.length).toBeLessThan(2 * 1024 * 1024)
    expect(new TextEncoder().encode(oversizedCjkHtml).byteLength).toBeGreaterThan(2 * 1024 * 1024)

    // Host mountFrame rejects immediately!
    await expect(
      mountFrame(container, {
        html: oversizedCjkHtml,
        theme: 'light',
        preview: true,
        signal: controller.signal,
        onCall: vi.fn(),
        onError: vi.fn(),
      }),
    ).rejects.toThrow(/大小限制/)

    // Direct relay receive() ALSO rejects multi-byte UTF-8 > 2 MiB without mounting inner iframe!
    const iframe = dom.window.document.createElement('iframe')
    container.append(iframe)
    const relay = iframe.contentWindow!
    const nonce = 'f0e1d2c3b4a5968778695a4b3c2d1e0f'
    relay.location.hash = '#nonce=' + nonce
    write(relay, sandboxHtml)
    const ch = new MessageChannel()
    const connected = new Promise<unknown>(resolve => { ch.port1.onmessage = e => resolve(e.data) })
    relay.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: relay.parent,
        data: { type: 'fioly:connect', nonce },
        ports: [ch.port2],
      }),
    )
    expect(await connected).toBe('fioly:connected:' + nonce)
    ch.port1.postMessage(JSON.stringify({ type: 'init', html: oversizedCjkHtml, theme: 'light', preview: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(relay.document.querySelector('iframe')).toBeNull()
  })

  test('S7: per-frame host rate limiter blocks write floods cleanly without forwarding excess calls', async () => {
    const onCall = vi.fn(async () => null)
    const html = `<!doctype html><body><output id="out"></output><script>
      (async () => {
        let ok = 0, blocked = 0;
        for (let i = 0; i < 10; i++) {
          try { await fioly.db.put('flood', 'k' + i, i); ok++; }
          catch (err) { if (String(err.message).includes('频繁')) blocked++; }
        }
        document.getElementById('out').textContent = ok + ':' + blocked;
      })();
    </script></body>`

    const { frame } = await bootSandboxFrame({
      html,
      theme: 'light',
      preview: true,
      signal: controller.signal,
      rateLimit: { writesPerSecond: 3, writeBurst: 3 },
      onCall,
      onError: vi.fn(),
    })

    expect(await frame.inspect()).toBe('3:7')
    expect(onCall).toHaveBeenCalledTimes(3)
    frame.destroy()
  })

  test('sessionGuard rejects RPCs once frame session is suspended or stopped', async () => {
    let active = true
    const onCall = vi.fn(async () => ({ ok: true }))
    const html = `<!doctype html><body><button id="go">Go</button><output id="out"></output><script>
      document.getElementById('go').onclick = async () => {
        try {
          await fioly.state.get();
          document.getElementById('out').textContent = 'ALLOWED';
        } catch (err) {
          document.getElementById('out').textContent = 'BLOCKED:' + err.message;
        }
      };
    </script></body>`

    const { frame } = await bootSandboxFrame({
      html,
      theme: 'light',
      preview: true,
      signal: controller.signal,
      sessionGuard: () => active,
      onCall,
      onError: vi.fn(),
    })

    await frame.act({ action: 'click', selector: '#go' })
    expect(await frame.inspect()).toContain('ALLOWED')
    expect(onCall).toHaveBeenCalledOnce()

    active = false
    await frame.act({ action: 'click', selector: '#go' })
    expect(await frame.inspect()).toContain('BLOCKED:')
    expect(onCall).toHaveBeenCalledOnce() // Blocked before reaching onCall!
    frame.destroy()
  })
})
