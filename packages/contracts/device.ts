import { linuxToolNames } from './mobile-linux.ts'

export const builtInDeviceTools = ['device_time', 'device_notes', 'health_today', 'calendar_busy', 'folder_list', 'folder_read'] as const
export const externalTools = ['web_search', 'read_webpage', 'mcp_list', 'mcp_query'] as const
export const localToolNames = [
  ...builtInDeviceTools, ...externalTools, ...linuxToolNames, 'create_document', 'create_image', 'codemode', 'community_appointment',
] as const
export type LocalToolName = typeof localToolNames[number]
export type DevicePlatform = 'web' | 'android' | 'ios' | 'desktop'
export type DeviceRegistration = { name: string; platform: DevicePlatform; tools: LocalToolName[]; localOnly?: boolean }
export type DeviceInfo = DeviceRegistration & { id: string; online: boolean; lastSeen: number }
export type ExecutionTarget = { deviceId: string; allowHandoff: boolean }
export type DeviceToolSpec = { name: string; description: string; parameters: Record<string, unknown>; local?: true }
export type DeviceCall = { id: string; name: string; args: Record<string, unknown>; completed?: boolean }
export type DeviceOutcome = { text: string; error?: boolean }
export type DeviceTurn = { text: string; calls: DeviceCall[] }
export type DeviceJob = {
  runId: string
  roomId: string
  deviceId: string
  lease: string
  prompt: string
  tools: DeviceToolSpec[]
  allowHandoff: boolean
}

// Rounds start at zero. Tool IDs come exclusively from the server's preceding model turn.
export type DeviceStep =
  | { kind: 'generate'; round: number }
  | { kind: 'tool'; callId: string; local?: DeviceOutcome }
  | { kind: 'finish' }
export type DeviceStepResult =
  | { kind: 'turn'; turn: DeviceTurn }
  | { kind: 'result'; result: DeviceOutcome }
  | { kind: 'done' }
export type DeviceHooks = {
  step: (step: DeviceStep) => Promise<DeviceStepResult>
  local: (call: DeviceCall) => Promise<DeviceOutcome>
}
export type DeviceRunner = (job: DeviceJob, storageKey: string, hooks: DeviceHooks, signal: AbortSignal) => Promise<void>
export type RunnerCommand =
  | { type: 'start'; job: DeviceJob; storageKey: string }
  | { type: 'cancel' }
  | { type: 'reply'; id: number; value: DeviceStepResult | DeviceOutcome }
  | { type: 'error'; id: number; message: string }
export type RunnerEvent =
  | { type: 'step'; id: number; step: DeviceStep }
  | { type: 'local'; id: number; call: DeviceCall }
  | { type: 'complete' }
  | { type: 'failed'; message: string }

// All paths require the current Better Auth session. POSTs return JSON.
// POST /api/devices/register  DeviceRegistration → DeviceInfo (stable within the session)
// GET  /api/devices → DeviceInfo[] (only my devices)
// POST /api/devices/:deviceId/claim {} → { job: DeviceJob | null } (also heartbeats idle device)
// POST /api/devices/:deviceId/offline {} → { ok: true }
// POST /api/device-runs/:runId/ping {deviceId,lease} → { ok: true }
// POST /api/device-runs/:runId/step {deviceId,lease,step: DeviceStep} → DeviceStepResult
// POST /api/device-runs/:runId/release {deviceId,lease,reason:'background'|'disabled'|'failed'} → { ok: true }
