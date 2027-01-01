export interface StepResult {
  method: string
  path: string
  status: number
  location?: string
  body: unknown
  pass: boolean
  expect?: unknown
  diff?: string[]
  error?: string
  saved?: Record<string, unknown>
}

export interface BatchResult {
  ok: boolean
  passed: boolean
  data: {
    steps: StepResult[]
    summary: {
      total: number
      passed: number
      failed: number
    }
  }
  error?: { code: string; message: string }
}

export interface SpawnServerSpec {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string | undefined>
  baseUrl?: string
  readyPath?: string
  readyPattern?: RegExp
  timeoutMs?: number
}

export interface SpawnedServer {
  baseUrl: string
  close: () => Promise<void>
}

export class BatchError extends Error {
  readonly code: string
  constructor(code: string, message: string)
}

export function parseJsonl(input: string): Array<Record<string, unknown>>
export function interpolate(value: unknown, vars: Record<string, unknown>): unknown
export function getByPath(body: unknown, path: string): unknown
export function subsetDiff(actual: unknown, expected: unknown, path?: string): string[]
export function updateCookies(jar: Map<string, string>, setCookies: string[]): void
export function splitCommand(commandLine: string): string[]
export function runJsonlSteps(
  steps: Array<Record<string, unknown>>,
  options?: Record<string, unknown>,
): Promise<BatchResult>
export function runJsonlSuite(
  file: string,
  options?: Record<string, unknown>,
): Promise<BatchResult>
export function spawnServer(
  spec: string | SpawnServerSpec,
  options?: Record<string, unknown>,
): Promise<SpawnedServer>
