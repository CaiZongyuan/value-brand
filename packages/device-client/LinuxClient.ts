import { Capacitor, registerPlugin } from '@capacitor/core'
import type { DeviceCall, DeviceOutcome } from '../contracts/device'
import { isLinuxTool, linuxToolDefinitions, linuxToolsFor, type LinuxStatus, type LinuxTool } from '../contracts/mobile-linux'
import { t } from '../ui/i18n'

type Owner = { server: string; serverId: string; userId: string }
type Request = Owner & { requestId: string; tool: LinuxTool; operation: string; input: string }
const native = registerPlugin<{
  status(owner: Owner): Promise<LinuxStatus>
  enable(owner: Owner): Promise<LinuxStatus>
  disable(owner: Owner): Promise<void>
  cancel(options: Owner & { requestId?: string }): Promise<void>
  run(request: Request): Promise<{ text: string }>
}>('FiolyLinux')

function owner(storageKey: string): Owner {
  const data: unknown = JSON.parse(storageKey)
  if (!Array.isArray(data) || data.length !== 3 || !data.every(value => typeof value === 'string' && value)) {
    throw new Error('Invalid mobile owner')
  }
  return { server: data[0], serverId: data[1], userId: data[2] }
}

const unavailable: LinuxStatus = {
  packaged: false, enabled: false, reason: 'unavailable', availableBytes: 0, requiredBytes: 0,
  shell: false, python: false, install: false,
}

export async function linuxStatus(storageKey: string): Promise<LinuxStatus> {
  try {
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('FiolyLinux')) {
      return { ...unavailable, reason: 'not_packaged' }
    }
    return await native.status(owner(storageKey))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'BUSY') {
      return { ...unavailable, reason: 'busy' }
    }
    return unavailable
  }
}

export async function linuxCapabilities(storageKey: string) {
  return linuxToolsFor(await linuxStatus(storageKey))
}

export async function changeLinux(storageKey: string, enabled: boolean) {
  const account = owner(storageKey)
  if (enabled) return native.enable(account)
  await native.disable(account)
  return linuxStatus(storageKey)
}

export async function stopLinux(storageKey: string) {
  await native.cancel(owner(storageKey))
}

export async function runLinux(storageKey: string, call: DeviceCall, signal: AbortSignal): Promise<DeviceOutcome> {
  const denied = { error: true, text: t('本机 Linux 操作不可用或未获允许', 'Linux operation unavailable or denied') }
  signal.throwIfAborted()
  if (document.hidden || call.completed || !isLinuxTool(call.name)) return denied
  const args = linuxToolDefinitions[call.name][1].safeParse(call.args)
  if (!args.success) return denied
  const tools = await linuxCapabilities(storageKey)
  signal.throwIfAborted()
  if (document.hidden || !tools.includes(call.name)) return denied
  const account = owner(storageKey)
  const requestId = crypto.randomUUID()
  const cancel = () => { void native.cancel({ ...account, requestId }).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await native.run({ ...account, requestId, tool: call.name, ...args.data })
    signal.throwIfAborted()
    if (document.hidden || typeof result.text !== 'string' || new TextEncoder().encode(result.text).length > 24000) return denied
    return { text: result.text }
  } catch {
    signal.throwIfAborted()
    return denied
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
