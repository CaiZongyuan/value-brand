import { prepareWidget, type WidgetReply, type WidgetRequest } from './engine.ts'
import type { WidgetOutput, WidgetRunner } from './types.ts'

type Job = {
  request: WidgetRequest
  resolve: (output: WidgetOutput) => void
  reject: (reason: unknown) => void
  signal?: AbortSignal
  cancel: () => void
}

// One message in flight. Reuse the compiled module, never a widget's JS context.
const queue: Job[] = []
let worker: Worker | undefined
let timer: ReturnType<typeof setTimeout>

function dispose() {
  clearTimeout(timer)
  worker?.terminate()
  worker = undefined
  window.removeEventListener('pagehide', exit)
}

function exit() {
  dispose()
  for (const job of queue.splice(0)) {
    job.signal?.removeEventListener('abort', job.cancel)
    job.reject(new DOMException('已退出应用', 'AbortError'))
  }
}

function start() {
  clearTimeout(timer)
  const job = queue[0]
  if (!job) {
    if (worker) {
      worker.onmessage = worker.onmessageerror = worker.onerror = null
      timer = setTimeout(dispose, 30_000)
    }
    return
  }

  const fail = () => finish(job, { error: new Error('无法运行本机应用'), terminate: true })
  try {
    worker ??= new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' })
    window.addEventListener('pagehide', exit)
    worker.onerror = worker.onmessageerror = fail
    worker.onmessage = ({ data }: MessageEvent<WidgetReply>) => {
      finish(job, 'error' in data ? { error: new Error(data.error) } : data)
    }
    // Also covers loading, HTML parsing and native operations outside the VM interrupt hook.
    timer = setTimeout(() => finish(job, { error: new DOMException('应用运行超时', 'TimeoutError'), terminate: true }), 5_000)
    worker.postMessage(job.request)
  } catch {
    fail()
  }
}

function finish(job: Job, result: { output: WidgetOutput } | { error: unknown; terminate?: boolean }) {
  const index = queue.indexOf(job)
  if (index < 0) return
  queue.splice(index, 1)
  job.signal?.removeEventListener('abort', job.cancel)
  if ('output' in result) job.resolve(result.output)
  else job.reject(result.error)
  if (index !== 0) return
  if ('error' in result && result.terminate) dispose()
  start()
}

export const runWidget: WidgetRunner = async (html, state, event, signal) => {
  signal?.throwIfAborted()
  if (!globalThis.Worker) throw new Error('此设备不支持本机应用')
  if (queue.length >= 32) throw new Error('应用繁忙，请稍后重试')
  const request = prepareWidget(html, state, event)
  return new Promise((resolve, reject) => {
    const job: Job = { request, resolve, reject, signal, cancel: () => finish(job, { error: signal?.reason, terminate: true }) }
    signal?.addEventListener('abort', job.cancel, { once: true })
    queue.push(job)
    if (queue.length === 1) start()
  })
}
