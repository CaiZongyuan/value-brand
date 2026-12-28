import type { DeviceStep, DeviceStepResult, DeviceToolSpec, LocalToolName } from './device.ts'
import type { Run } from './server.ts'

export interface DeviceSession {
  tools: DeviceToolSpec[]
  step: (step: DeviceStep) => Promise<DeviceStepResult>
  // Resolve only from an authoritative final model turn. Never accept a client-supplied answer.
  answer: () => string
  handoff: () => Promise<string>
}
export interface DeviceBroker {
  dispatch: (run: Run, session: DeviceSession, signal: AbortSignal) => Promise<string>
  capabilities: (run: Run) => LocalToolName[]
  close: () => void
}
