import type { DeviceHooks, DeviceRunner, RunnerEvent } from '../contracts/device.ts'
import type { LoopJob } from './core.ts'
import type { WorkerCommand } from './worker.ts'

const prefix = 'value-brand:pi:'
const timeoutMs = 180_000

async function databaseName(storageKey: string, runId: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([storageKey, runId]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return prefix + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Keep the lock through deletion, including forced termination. A blocked delete stays queued in IndexedDB.
function discard(name: string) {
  return new Promise<void>(resolve => {
    const request = indexedDB.deleteDatabase(name)
    const timer = setTimeout(resolve, 2_000)
    request.onsuccess = request.onerror = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

// A tab or OS crash can skip finally. Never touch a database that still has a live owner.
async function reclaimOrphans(current: string) {
  const databases = await indexedDB.databases?.()
  for (const { name } of databases ?? []) {
    if (!name?.startsWith(prefix) || name === current || !/^[0-9a-f]{64}$/.test(name.slice(prefix.length))) continue
    await navigator.locks.request(name, { ifAvailable: true }, lock => lock && discard(name))
  }
}

async function execute(job: LoopJob, database: string, hooks: DeviceHooks, cancelled: AbortSignal) {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  const send = (command: WorkerCommand) => worker.postMessage(command)
  try {
    await new Promise<void>((resolve, reject) => {
      cancelled.throwIfAborted()
      cancelled.addEventListener('abort', () => reject(cancelled.reason), { once: true })
      worker.onerror = worker.onmessageerror = () => reject(new Error('无法运行设备执行器'))
      worker.onmessage = async ({ data }: MessageEvent<RunnerEvent>) => {
        if (cancelled.aborted) return
        if (data.type === 'complete') return resolve()
        if (data.type === 'failed') return reject(new Error(data.message))
        try {
          const value = data.type === 'local' ? await hooks.local(data.call) : await hooks.step(data.step)
          if (!cancelled.aborted) send({ type: 'reply', id: data.id, value })
        } catch (error) {
          reject(error)
        }
      }
      send({ type: 'start', job, database })
    })
  } finally {
    // Terminate even if the worker is stuck opening IndexedDB or awaiting its parent.
    worker.terminate()
    await discard(database)
  }
}

export const runBrowser: DeviceRunner = async ({ runId, prompt, tools }, storageKey, hooks, signal) => {
  signal.throwIfAborted()
  if (!navigator.locks || !globalThis.indexedDB || !globalThis.Worker) throw new Error('此设备不支持本机执行')
  const exit = new AbortController()
  const onExit = () => exit.abort()
  const timeout = setTimeout(() => exit.abort(new DOMException('设备执行超时', 'TimeoutError')), timeoutMs)
  const cancelled = AbortSignal.any([signal, exit.signal])
  window.addEventListener('pagehide', onExit)
  try {
    const database = await databaseName(storageKey, runId)
    await navigator.locks.request(database, { ifAvailable: true }, async lock => {
      cancelled.throwIfAborted()
      if (!lock) throw new DOMException('此任务正在其他页面执行', 'InvalidStateError')
      void reclaimOrphans(database).catch(() => {})
      await execute({ runId, prompt, tools }, database, hooks, cancelled)
    })
  } finally {
    clearTimeout(timeout)
    window.removeEventListener('pagehide', onExit)
    exit.abort()
  }
}
