import {
  getHostReactRuntime,
  REACT_RUNTIME_VERSION,
  registerHostReactRuntime,
  type HostReactRuntimeAsset,
} from '../../app-runtime/react-runtime.ts'
import { CURRENT_SDK_VERSION } from '../../app-sdk/manifest.ts'
import type { BuildResult, Project } from './contract.ts'
import { tryZeroBuildWebProject } from './compiler.html.ts'

export const COMPILER_IDLE_TTL_MS = 60_000
export const COMPILER_BUILD_TIMEOUT_MS = 20_000
export const MAX_QUEUED_COMPILES = 16

export type PackageSource = {
  entry: string
  files: Record<string, string>
  version: string
  integrity: string
}

export type CompileRequest = {
  project: Project
  packages: Record<string, PackageSource>
  externalizeReact?: boolean
  includeReactRuntime?: boolean
}

export type CompilerWorkerMessage = CompileRequest | { type: 'react-runtime' }

export type CompileReply =
  | { result: BuildResult; reactRuntime?: string; reactRuntimeVersion?: string }
  | { reactRuntime: string; reactRuntimeVersion: string }
  | { error: string }

export type CompileOptions = {
  signal: AbortSignal
  packages?: Record<string, PackageSource>
  /** When true on React projects, externalizes React/ReactDOM to host `window.__VB_REACT__` preamble. */
  externalizeReact?: boolean
}

type DesktopBridge = {
  buildProject?: (request: CompileRequest) => Promise<BuildResult>
}

type AppBuilderBridge = {
  build?: (request: CompileRequest) => Promise<{
    html: string
    sha256?: string
    contentDigest?: string
    lock: Record<string, { version: string; integrity: string }>
    externalizedReact?: boolean
  }>
}

type WorkerJob = {
  message: CompilerWorkerMessage
  resolve: (reply: CompileReply) => void
  reject: (reason: unknown) => void
  signal: AbortSignal
  cancel: () => void
}

const encoder = new TextEncoder()

// Single bounded esbuild-wasm worker with a 60s idle TTL.
// Reuses the initialized WASM instance across builds instead of terminating after every compile.
const queue: WorkerJob[] = []
let worker: Worker | undefined
let timer: ReturnType<typeof setTimeout> | undefined

function detachPagehide() {
  globalThis.window?.removeEventListener('pagehide', disposeCompilerWorker)
}

function terminateWorker() {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  worker?.terminate()
  worker = undefined
  detachPagehide()
}

/**
 * Releases the warm compiler worker immediately (e.g. on memory pressure, cancel, or teardown).
 */
export function disposeCompilerWorker(): void {
  terminateWorker()
  for (const job of queue.splice(0)) {
    job.signal.removeEventListener('abort', job.cancel)
    job.reject(new DOMException('本机编译已取消', 'AbortError'))
  }
}

function startNext() {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  while (queue[0]?.signal.aborted) {
    const aborted = queue.shift()!
    aborted.signal.removeEventListener('abort', aborted.cancel)
    aborted.reject(aborted.signal.reason)
  }
  const job = queue[0]
  if (!job) {
    if (worker) {
      worker.onmessage = worker.onmessageerror = worker.onerror = null
      timer = setTimeout(terminateWorker, COMPILER_IDLE_TTL_MS)
    }
    return
  }

  const fail = () => finishJob(job, { error: new Error('无法在本机编译应用'), terminate: true })
  try {
    worker ??= new Worker(new URL('./compiler.worker.ts', import.meta.url), { type: 'module' })
    globalThis.window?.addEventListener('pagehide', disposeCompilerWorker)
    worker.onerror = worker.onmessageerror = fail
    worker.onmessage = ({ data }: MessageEvent<CompileReply>) => {
      if ('error' in data) finishJob(job, { error: new Error(data.error) })
      else finishJob(job, { reply: data })
    }
    timer = setTimeout(
      () => finishJob(job, { error: new DOMException('本机编译超时', 'TimeoutError'), terminate: true }),
      COMPILER_BUILD_TIMEOUT_MS,
    )
    worker.postMessage(job.message)
  } catch {
    fail()
  }
}

function finishJob(job: WorkerJob, outcome: { reply: CompileReply } | { error: unknown; terminate?: boolean }) {
  const index = queue.indexOf(job)
  if (index < 0) return
  queue.splice(index, 1)
  job.signal.removeEventListener('abort', job.cancel)
  if ('reply' in outcome) job.resolve(outcome.reply)
  else job.reject(outcome.error)
  if (index !== 0) return
  if ('error' in outcome && outcome.terminate) terminateWorker()
  startNext()
}

function dispatchToWorker(message: CompilerWorkerMessage, signal: AbortSignal): Promise<CompileReply> {
  signal.throwIfAborted()
  if (!globalThis.Worker) throw new Error('此设备不支持本机编译')
  if (queue.length >= MAX_QUEUED_COMPILES) throw new Error('本机编译队列繁忙，请稍后重试')
  return new Promise<CompileReply>((resolve, reject) => {
    const job: WorkerJob = {
      message,
      resolve,
      reject,
      signal,
      cancel: () => finishJob(job, { error: signal.reason, terminate: queue[0] === job }),
    }
    signal.addEventListener('abort', job.cancel, { once: true })
    queue.push(job)
    if (queue.length === 1) startNext()
  })
}

async function computeDigest(html: string): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(html))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Loads the host React 19 runtime bundle once (either from memory cache or via the warm compiler worker).
 */
export async function loadHostReactRuntime(signal: AbortSignal): Promise<HostReactRuntimeAsset | undefined> {
  const cached = getHostReactRuntime()
  if (cached) return cached
  if (!globalThis.Worker) return undefined
  const reply = await dispatchToWorker({ type: 'react-runtime' }, signal)
  if ('reactRuntime' in reply && typeof reply.reactRuntime === 'string') {
    const version = reply.reactRuntimeVersion ?? REACT_RUNTIME_VERSION
    registerHostReactRuntime(reply.reactRuntime, version)
    return { source: reply.reactRuntime, version }
  }
  return undefined
}

export async function compileProject(
  project: Project,
  { signal, packages = {}, externalizeReact = false }: CompileOptions,
): Promise<BuildResult> {
  signal.throwIfAborted()
  if (project.kind === 'plugin') throw new Error('插件使用独立的构建流程')

  // Fast Path 1: True L1 Zero-Build for single-file web HTML/CSS/JS with zero TS/JSX/npm imports.
  // Bypasses esbuild-wasm & Worker completely (~1-16ms, 0 MiB WASM overhead).
  if (project.kind === 'web' && Object.keys(packages).length === 0) {
    const zero = tryZeroBuildWebProject(project)
    if (!zero.fallback) {
      const contentDigest = await computeDigest(zero.html)
      signal.throwIfAborted()
      return {
        html: zero.html,
        lock: Object.create(null),
        sdkVersion: CURRENT_SDK_VERSION,
        ...(contentDigest ? { contentDigest } : {}),
      }
    }
  }

  // Fast Path 2: Native Electron build hook when running inside Fioly Desktop.
  const win = globalThis.window as
    | (Window & { fiolyDesktop?: DesktopBridge; fiolyAppBuilder?: AppBuilderBridge })
    | undefined
  const desktop = win?.fiolyDesktop
  const appBuilder = win?.fiolyAppBuilder
  const nativeFn =
    typeof desktop?.buildProject === 'function'
      ? (req: CompileRequest) => desktop.buildProject!(req)
      : typeof appBuilder?.build === 'function'
        ? async (req: CompileRequest): Promise<BuildResult> => {
            const out = await appBuilder.build!(req)
            const contentDigest = out.contentDigest ?? out.sha256
            return {
              html: out.html,
              lock: out.lock,
              sdkVersion: CURRENT_SDK_VERSION,
              ...(out.externalizedReact ? { reactRuntimeVersion: REACT_RUNTIME_VERSION } : {}),
              ...(contentDigest ? { contentDigest } : {}),
            }
          }
        : undefined
  if (nativeFn) {
    const nativePromise = nativeFn({ project, packages, externalizeReact })
    const result = await new Promise<BuildResult>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      nativePromise.then(
        value => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        err => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
    signal.throwIfAborted()
    return result
  }

  // Path 3: Single bounded warm esbuild-wasm Worker (60s idle TTL).
  const includeReactRuntime = project.kind === 'react' && externalizeReact && !getHostReactRuntime()
  const reply = await dispatchToWorker(
    { project, packages, externalizeReact, includeReactRuntime },
    signal,
  )
  if (!('result' in reply)) throw new Error('无法在本机编译应用')
  if (reply.reactRuntime) {
    registerHostReactRuntime(reply.reactRuntime, reply.reactRuntimeVersion ?? REACT_RUNTIME_VERSION)
  }
  return reply.result
}
