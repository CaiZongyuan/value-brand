import { jsonPost, type Api } from '../contracts/index.ts'
import { capability, devicePath, lease, receipt, type Lease, type Receipt, type Source } from '../light-apps/watches/contract.ts'
import { checkQuote, readPublic, type ReadSource } from '../light-apps/watches/quote.ts'

type DesktopRead = (input: { url: string; method: 'GET' }, signal: AbortSignal) => Promise<{
  status: number; headers: Record<string, string>; body: string
}>

export function desktopSource(load: () => Promise<object>): ReadSource {
  return async (url, signal) => {
    const bridge: { deviceFetch?: DesktopRead } = await load()
    signal.throwIfAborted()
    if (!bridge.deviceFetch) return readPublic(url, signal)
    const { body, status, headers } = await bridge.deviceFetch({ url, method: 'GET' }, signal)
    return new Response(status === 200 ? body : null, { status, headers })
  }
}

function status(error: unknown) {
  return error instanceof Error && 'status' in error ? error.status : undefined
}

export function createWatchClient(api: Api, identity: string, read?: ReadSource) {
  const key = 'vb-watch:' + identity
  let active: AbortController | undefined
  let pending: Receipt | undefined
  let unavailable = false

  function pause() {
    active?.abort()
    active = undefined
  }

  function disable(deviceId: string) {
    pause()
    localStorage.setItem(key + ':disable', deviceId)
    void revoke(deviceId).catch(() => {})
  }

  async function revoke(deviceId: string) {
    try {
      await api(devicePath + '/disable', {
        ...jsonPost({ deviceId, capability }), keepalive: true, signal: AbortSignal.timeout(6500),
      })
    } catch (error) {
      if (status(error) !== 403 && status(error) !== 404) throw error
    }
    if (localStorage.getItem(key + ':disable') === deviceId) localStorage.removeItem(key + ':disable')
  }

  async function submit(result: Receipt, signal: AbortSignal) {
    try {
      await api(devicePath + '/result', {
        ...jsonPost(result), signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
      })
    } catch (error) {
      if (![400, 403, 404, 409].includes(Number(status(error)))) throw error
    }
    signal.throwIfAborted()
    pending = undefined
    localStorage.removeItem(key + ':result')
  }

  async function poll(deviceId: string, isCurrent = () => true) {
    if (active || unavailable || document.hidden || !isCurrent()) return
    const controller = new AbortController()
    active = controller
    const { signal } = controller
    const post = <T>(action: string, input: unknown) => api<T>(devicePath + '/' + action, {
      ...jsonPost(input), signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
    })
    try {
      const disabled = localStorage.getItem(key + ':disable')
      if (disabled) await revoke(disabled)
      signal.throwIfAborted()
      const saved = localStorage.getItem(key + ':result')
      if (saved && !pending) {
        try {
          pending = receipt.parse(JSON.parse(saved))
        } catch {
          localStorage.removeItem(key + ':result')
        }
      }
      if (pending && pending.deviceId !== deviceId) {
        pending = undefined
        localStorage.removeItem(key + ':result')
      }
      if (pending) await submit(pending, signal)
      if (!isCurrent()) return
      const { job } = await post<{ job: Lease | null }>('claim', { deviceId, capability })
      if (!job || job.deviceId !== deviceId || !lease.safeParse(job).success || !isCurrent()) return
      signal.throwIfAborted()
      const start = Date.now()
      const { source, remainingMs } = await post<{ source: Source; remainingMs: number }>('begin', job)
      const budget = Math.min(8000, remainingMs - (Date.now() - start))
      if (!Number.isFinite(budget) || budget <= 0 || document.hidden || !isCurrent()) return
      signal.throwIfAborted()
      const timeout = AbortSignal.timeout(budget)
      const result = await checkQuote(source, AbortSignal.any([signal, timeout]), read)
      signal.throwIfAborted()
      pending = { ...job, result }
      try {
        localStorage.setItem(key + ':result', JSON.stringify(pending))
      } catch {
        // Even with a full cache, keep the receipt until this foreground host gets an acknowledgement.
      }
      await submit(pending, signal)
    } catch (error) {
      if (status(error) === 404) unavailable = true
    } finally {
      if (controller === active) active = undefined
    }
  }

  return { poll, pause, disable }
}
