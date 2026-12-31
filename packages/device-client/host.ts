import { HttpError } from '../client-runtime'
import { isLinuxTool } from '../contracts/mobile-linux'
import { jsonPost, type Api } from '../contracts'
import type {
  DeviceCall,
  DeviceInfo,
  DeviceJob,
  DeviceOutcome,
  DeviceRegistration,
  DeviceRunner,
  DeviceStep,
  DeviceStepResult,
} from '../contracts/device'

export type HostStatus = 'connecting' | 'online' | 'running' | 'waiting' | 'offline' | 'other-tab'
export type Approval = {
  job: DeviceJob
  call: DeviceCall
  resolve: (value: DeviceOutcome) => void
  authorizeExternal?: (read: AbortSignal) => Promise<AbortSignal>
}
export type HostState = { status: HostStatus; device?: DeviceInfo; job?: DeviceJob; approval?: Approval }

type Options = {
  api: Api
  identity: string
  isCurrent?: () => boolean
  registration: DeviceRegistration
  runner: DeviceRunner
  change: (state: HostState) => void
  failed: (error: unknown) => void
}

function route(job: DeviceJob, action: string) {
  return '/api/device-runs/' + encodeURIComponent(job.runId) + '/' + action
}

function claim(job: DeviceJob) {
  return { deviceId: job.deviceId, lease: job.lease }
}

// A host owns at most one lease. The registration and all credentials stay outside the runner.
export function createDeviceHost({ api, identity, registration, runner, change, failed, isCurrent = () => true }: Options) {
  let device: DeviceInfo | undefined
  let active: { job: DeviceJob; controller: AbortController } | undefined
  let lifetime: AbortController | undefined
  let next: ReturnType<typeof setTimeout> | undefined
  let polling = false
  let leaving = false
  let ownsDevice = false
  let requested = false
  let stopped = false

  function release(job: DeviceJob, reason: 'background' | 'disabled' | 'failed') {
    return api(route(job, 'release'), {
      ...jsonPost({ ...claim(job), reason }), keepalive: true, signal: AbortSignal.timeout(6500),
    }).catch(
      () => {},
    )
  }

  function wake() {
    if (!lifetime || !ownsDevice || stopped || active || leaving) return
    if (polling) {
      requested = true
      return
    }
    clearTimeout(next)
    next = setTimeout(poll, 0)
  }

  async function poll() {
    if (!lifetime || !ownsDevice || polling || active || stopped || leaving) return
    const { signal } = lifetime
    polling = true
    requested = false
    try {
      if (!isCurrent()) return
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)])
      if (!device) {
        const info = await api<DeviceInfo>('/api/devices/register', {
          ...jsonPost(registration),
          signal: timeout,
        })
        signal.throwIfAborted()
        device = info
        if (!isCurrent()) return
      }
      const { job } = await api<{ job: DeviceJob | null }>(
        '/api/devices/' + encodeURIComponent(device.id) + '/claim',
        {
          ...jsonPost({}),
          signal: timeout,
        },
      )
      signal.throwIfAborted()
      if (!isCurrent()) return
      if (!job) change({ device, status: 'online' })
      else if (job.deviceId === device.id) void run(job)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof HttpError && [403, 404].includes(error.status)) device = undefined
      change({ status: 'offline', device })
    } finally {
      polling = false
      if (lifetime && ownsDevice && !active && !stopped)
        next = setTimeout(poll, requested || signal.aborted ? 0 : 12000)
    }
  }

  async function run(job: DeviceJob) {
    const controller = new AbortController()
    const signal = controller.signal
    active = { job, controller }
    change({ status: 'running', device, job })
    let finished = false
    let heartbeat: ReturnType<typeof setTimeout>
    async function renew() {
      if (signal.aborted || finished) return
      try {
        if (!isCurrent()) return controller.abort()
        const result = await api<{ ok: boolean }>(route(job, 'ping'), {
          ...jsonPost(claim(job)),
          signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
        })
        if (result?.ok !== true || !isCurrent()) controller.abort()
      } catch {
        // Reclaim over the authenticated channel before continuing after a lost lease.
        controller.abort()
      }
    }
    async function ping() {
      await renew()
      if (!signal.aborted && !finished) heartbeat = setTimeout(ping, 6000)
    }
    heartbeat = setTimeout(ping, 6000)

    async function step(request: DeviceStep) {
      signal.throwIfAborted()
      const data = await api<DeviceStepResult>(route(job, 'step'), {
        ...jsonPost({ ...claim(job), step: request }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(125000)]),
      })
      signal.throwIfAborted()
      if (data.kind === 'done') finished = true
      return data
    }
    async function local(call: DeviceCall): Promise<DeviceOutcome> {
      signal.throwIfAborted()
      if (document.hidden || !registration.tools.some((name) => name === call.name)) {
        return { error: true, text: 'Device tool unavailable' }
      }
      if (call.name === 'device_time') {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
        return {
          text: JSON.stringify({ now: new Date().toISOString(), zone, local: new Date().toLocaleString() }),
        }
      }
      if (isLinuxTool(call.name)) {
        const { runLinux } = await import('./LinuxClient')
        return runLinux(identity, call, signal)
      }
      return new Promise<DeviceOutcome>((resolve, reject) => {
        const pending = new AbortController()
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        const approval: Approval = {
          job,
          call,
          async authorizeExternal(read) {
            // A stop on another device may have invalidated the lease since the last heartbeat.
            const active = AbortSignal.any([read, signal, pending.signal])
            active.throwIfAborted()
            await renew()
            active.throwIfAborted()
            return active
          },
          resolve(value) {
            if (signal.aborted || pending.signal.aborted || document.hidden) return
            pending.abort()
            signal.removeEventListener('abort', abort)
            change({ status: 'running', device, job })
            resolve(value)
          },
        }
        change({ status: 'waiting', device, job, approval })
      })
    }
    try {
      await runner(job, identity + ':' + job.deviceId, { step, local }, signal)
      if (!finished && !signal.aborted) throw new Error('Incomplete device run')
    } catch (error) {
      if (signal.aborted || finished) return
      if (error instanceof DOMException && error.name === 'InvalidStateError') return
      if (error instanceof HttpError && [401, 403, 409].includes(error.status)) return
      failed(error)
      await release(job, 'failed')
    } finally {
      clearTimeout(heartbeat)
      controller.abort()
      if (active?.controller === controller) {
        active = undefined
        if (lifetime && !stopped) {
          change({ device, status: 'online' })
          next = setTimeout(poll, finished ? 0 : 1500)
        }
      }
    }
  }

  function pause(reason: 'background' | 'disabled') {
    if (!lifetime) return
    lifetime.abort()
    lifetime = undefined
    const owned = ownsDevice
    ownsDevice = false
    clearTimeout(next)
    const previous = active
    active = undefined
    previous?.controller.abort()
    // A quick unlock must not reclaim the lease while its background release is in flight.
    if (device && owned && !leaving) {
      leaving = true
      const released = previous ? release(previous.job, reason) : api(
        '/api/devices/' + encodeURIComponent(device.id) + '/offline',
        { ...jsonPost({}), keepalive: true, signal: AbortSignal.timeout(6500) },
      ).catch(() => {})
      void released.finally(() => {
        leaving = false
        wake()
      })
    }
    if (!stopped) change({ status: 'offline', device })
  }
  function visible() {
    if (document.hidden) return pause('background')
    if (lifetime || stopped) return
    lifetime = new AbortController()
    const { signal } = lifetime
    change({ status: 'connecting', device })
    if (registration.platform !== 'web' || !navigator.locks) {
      ownsDevice = true
      return wake()
    }
    // Browser tabs sharing a session share a device, so only one tab may claim work.
    change({ status: 'other-tab', device })
    // When another visible tab owns this login, submit to its registration without claiming its lease.
    const peer = setTimeout(async () => {
      if (signal.aborted || ownsDevice || !registration.localOnly) return
      const rows = await api<DeviceInfo[]>('/api/devices', { signal }).catch(() => [])
      const current = rows.find(row => row.localOnly && row.online)
      if (current && !signal.aborted && !ownsDevice) change({ status: 'other-tab', device: current })
    }, 500)
    void navigator.locks
      .request('vivian-device:' + identity, { signal }, async () => {
        clearTimeout(peer)
        if (signal.aborted) return
        ownsDevice = true
        change({ status: 'connecting', device })
        wake()
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      })
      .catch((error) => {
        if (!signal.aborted) failed(error)
      })
  }
  function hide() {
    pause('background')
  }
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', visible)
  window.addEventListener('online', wake)
  visible()
  return {
    wake,
    close() {
      stopped = true
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', visible)
      window.removeEventListener('online', wake)
      pause('disabled')
    },
  }
}
