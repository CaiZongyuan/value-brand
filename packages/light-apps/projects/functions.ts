import { prepareFunction, workerTimeout, type FunctionOutput, type FunctionReply, type FunctionRequest } from './function-data.ts'

export const FUNCTION_IDLE_TTL_MS = 30_000
export const MAX_QUEUED_FUNCTIONS = 32

type Job = {
  request: FunctionRequest
  resolve: (output: FunctionOutput) => void
  reject: (reason: unknown) => void
  signal: AbortSignal
  cancel: () => void
}

// Single bounded warm QuickJS-WASI worker with 30s idle TTL (matching widgets/sandbox.ts).
// Reuses the compiled WebAssembly.Module (~3ms warm) while isolating every execution in a fresh QuickJS VM.
const queue: Job[] = []
let worker: Worker | undefined
let timer: ReturnType<typeof setTimeout> | undefined

function detachPagehide() {
  globalThis.window?.removeEventListener('pagehide', exit)
}

function dispose() {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  worker?.terminate()
  worker = undefined
  detachPagehide()
}

function exit() {
  dispose()
  for (const job of queue.splice(0)) {
    job.signal.removeEventListener('abort', job.cancel)
    job.reject(new DOMException('已退出应用', 'AbortError'))
  }
}

/**
 * Releases the warm QuickJS worker immediately (e.g. under memory pressure or teardown).
 */
export function disposeFunctionWorker(): void {
  exit()
}

function start() {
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
      timer = setTimeout(dispose, FUNCTION_IDLE_TTL_MS)
    }
    return
  }

  const fail = () => finish(job, { error: new Error('无法运行本机函数'), terminate: true })
  try {
    worker ??= new Worker(new URL('./function-web.worker.ts', import.meta.url), { type: 'module' })
    globalThis.window?.addEventListener('pagehide', exit)
    worker.onerror = worker.onmessageerror = fail
    worker.onmessage = ({ data }: MessageEvent<FunctionReply>) => {
      finish(job, 'error' in data ? { error: new Error(data.error) } : { output: data })
    }
    timer = setTimeout(
      () => finish(job, { error: new DOMException('函数运行超时', 'TimeoutError'), terminate: true }),
      workerTimeout,
    )
    worker.postMessage(job.request)
  } catch {
    fail()
  }
}

function finish(job: Job, result: { output: FunctionOutput } | { error: unknown; terminate?: boolean }) {
  const index = queue.indexOf(job)
  if (index < 0) return
  queue.splice(index, 1)
  job.signal.removeEventListener('abort', job.cancel)
  if ('output' in result) job.resolve(result.output)
  else job.reject(result.error)
  if (index !== 0) return
  if ('error' in result && result.terminate) dispose()
  start()
}

export async function runLocalFunction(
  source: string,
  input: unknown,
  db: Record<string, unknown>,
  signal: AbortSignal,
): Promise<FunctionOutput> {
  signal.throwIfAborted()
  if (!globalThis.Worker) throw new Error('此设备不支持本机函数')
  if (queue.length >= MAX_QUEUED_FUNCTIONS) throw new Error('本机函数繁忙，请稍后重试')
  const request = prepareFunction(source, input, db)
  return new Promise<FunctionOutput>((resolve, reject) => {
    const job: Job = {
      request,
      resolve,
      reject,
      signal,
      cancel: () => finish(job, { error: signal.reason, terminate: queue[0] === job }),
    }
    signal.addEventListener('abort', job.cancel, { once: true })
    queue.push(job)
    if (queue.length === 1) start()
  })
}
