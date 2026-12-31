export type ProjectKind = 'web' | 'react' | 'plugin'
export type ProjectTest = {
  action: 'click' | 'fill' | 'expectText'
  selector: string
  value?: string
}
export type Project = {
  format: 1
  kind: ProjectKind
  title: string
  entry: string
  files: Record<string, string>
  dependencies: Record<string, string>
  functions: Record<string, string>
  tests: ProjectTest[]
}
export type PackageLock = Record<string, { version: string; integrity: string }>
export type BuildResult = { html: string; lock: PackageLock }
export type ProjectVersion = { number: number; createdAt: number; project: Project; lock: PackageLock }
export type ProjectTurn = {
  request: string
  answer?: string
  summary?: string
  startedAt: number
  status: 'running' | 'ready' | 'failed' | 'stopped'
  steps: string[]
  characters?: number
  error?: string
  version?: number
}
export type ProjectRecord = {
  id: string
  revision: number
  updatedAt: number
  draft: Project
  prompt: string
  turns: ProjectTurn[]
  versions: ProjectVersion[]
}
export type ProjectCall = { op: string; args: unknown[] }
export type ProjectData = {
  state: Record<string, unknown>
  tables: Record<string, Record<string, unknown>>
  files: Record<string, string>
  functions?: Record<string, Record<string, unknown>>
}
export type FrameOptions = {
  html: string
  theme: 'light' | 'dark'
  preview: boolean
  signal: AbortSignal
  onCall: (call: ProjectCall) => Promise<unknown>
  onError: (message: string) => void
}
export type AppFrame = {
  inspect: () => Promise<string>
  act: (step: ProjectTest) => Promise<void>
  destroy: () => void
}
export const projectLimits = {
  files: 48, bytes: 256 * 1024, fileBytes: 128 * 1024, dataBytes: 2 * 1024 * 1024,
  dependencies: 12, versions: 12, turns: 32, tests: 12, bundleBytes: 2 * 1024 * 1024,
} as const
