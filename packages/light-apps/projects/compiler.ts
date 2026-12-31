import type { BuildResult, Project } from './contract.ts'

export type PackageSource = {
  entry: string
  files: Record<string, string>
  version: string
  integrity: string
}

export type CompileRequest = { project: Project; packages: Record<string, PackageSource> }
export type CompileReply = { result: BuildResult } | { error: string }

export async function compileProject(
  project: Project,
  { signal, packages = {} }: { signal: AbortSignal; packages?: Record<string, PackageSource> },
): Promise<BuildResult> {
  signal.throwIfAborted()
  if (project.kind === 'plugin') throw new Error('插件使用独立的构建流程')
  if (!globalThis.Worker) throw new Error('此设备不支持本机编译')

  // A private worker lets cancellation interrupt parsing or synchronous WASM work, too.
  const worker = new Worker(new URL('./compiler.worker.ts', import.meta.url), { type: 'module' })
  let timer: ReturnType<typeof setTimeout>
  let cancel: () => void
  return new Promise<BuildResult>((resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => reject(new DOMException('本机编译超时', 'TimeoutError')), 20_000)
    worker.onerror = worker.onmessageerror = () => reject(new Error('无法在本机编译应用'))
    worker.onmessage = ({ data }: MessageEvent<CompileReply>) => {
      if ('error' in data) reject(new Error(data.error))
      else resolve(data.result)
    }
    worker.postMessage({ project, packages } satisfies CompileRequest)
  }).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    worker.terminate()
  })
}
