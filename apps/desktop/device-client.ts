import type { DeviceRunner, RunnerCommand, RunnerEvent } from '../../packages/contracts/device.ts'
import type { LoopJob } from '../../packages/device-runtime/core.ts'

type Start = { type: 'start'; job: LoopJob }
type Request = Extract<RunnerEvent, { type: 'step' | 'local' }>
type FetchInput = { url: string; method: 'POST' | 'GET'; body?: string; headers?: Record<string, string> }
type FetchResult = { status: number; headers: Record<string, string>; body: string }

interface DesktopDevice {
  command(key: string, command: Start): Promise<Exclude<RunnerEvent, Request>>
  command(key: string, command: Exclude<RunnerCommand, { type: 'start' }>): Promise<void>
  onEvent(key: string, callback: (event: Request) => void): () => void
  fetch(key: string, input: FetchInput): Promise<FetchResult>
  cancelFetch(key: string): Promise<void>
  chooseFolder(): Promise<string | null>
  forgetFolder(): Promise<void>
  listFolder(): Promise<string[]>
  readFile(path: string): Promise<string>
}

declare global {
  interface Window { vivianDevice?: DesktopDevice }
}

function desktop() {
  const host = globalThis.window?.vivianDevice
  if (!host) throw new Error('桌面设备服务不可用')
  return host
}

export async function deviceFetch(input: FetchInput, signal: AbortSignal): Promise<FetchResult> {
  signal.throwIfAborted()
  const host = desktop()
  const key = crypto.randomUUID()
  const page = new AbortController()
  const active = AbortSignal.any([signal, page.signal])
  const hide = () => page.abort()
  const cancel = () => { void host.cancelFetch(key).catch(() => {}) }
  active.addEventListener('abort', cancel, { once: true })
  window.addEventListener('pagehide', hide, { once: true })
  try {
    return await host.fetch(key, input)
  } finally {
    window.removeEventListener('pagehide', hide)
    active.removeEventListener('abort', cancel)
    active.throwIfAborted()
  }
}

export const runDesktop: DeviceRunner = async (job, _storageKey, hooks, signal) => {
  signal.throwIfAborted()
  const host = desktop()
  const key = crypto.randomUUID()
  let active = true
  let hookError: unknown

  function cancel() {
    if (!active) return
    active = false
    void host.command(key, { type: 'cancel' }).catch(() => {})
  }

  async function receive(event: Request) {
    if (!active) return
    let reply: RunnerCommand
    try {
      const value = event.type === 'step' ? await hooks.step(event.step) : await hooks.local(event.call)
      reply = { type: 'reply', id: event.id, value }
    } catch (error) {
      hookError = error
      reply = { type: 'error', id: event.id, message: '设备请求失败' }
    }
    if (active) await host.command(key, reply)
  }

  const unsubscribe = host.onEvent(key, event => { void receive(event).catch(cancel) })
  signal.addEventListener('abort', cancel, { once: true })
  window.addEventListener('pagehide', cancel, { once: true })
  try {
    // The renderer alone needs the server lease and the account-specific storage key.
    const { runId, prompt, tools } = job
    const result = await host.command(key, { type: 'start', job: { runId, prompt, tools } })
    signal.throwIfAborted()
    if (result.type === 'failed') throw hookError ?? new Error(result.message)
  } finally {
    active = false
    window.removeEventListener('pagehide', cancel)
    signal.removeEventListener('abort', cancel)
    unsubscribe()
  }
}

export async function chooseFolder() { return desktop().chooseFolder() }
export async function forgetFolder() { await desktop().forgetFolder() }
export async function listFolder() { return desktop().listFolder() }
export async function readFile(path: string) { return desktop().readFile(path) }
