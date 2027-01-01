import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'
import { FramedRpcPeer } from './framing.ts'
import {
  RPC_ERROR_CODES,
  RpcError,
  type CatalogModelsParams,
  type CatalogModelsResult,
  type HandshakeParams,
  type HandshakeResult,
  type HostToolCallParams,
  type HostToolCallResult,
  type PingParams,
  type PingResult,
  type RunCancelResult,
  type RunStartParams,
  type RunStartResult,
  type RunStreamEvent,
  type ShutdownResult,
  type TurnStreamParams,
  type TurnStreamResult,
  type WorkerNotificationMap,
  type WorkerNotificationMethod,
  type WorkerReadyParams,
} from './protocol.ts'

export type HostToolCallHandler = (
  params: HostToolCallParams,
) => Promise<HostToolCallResult> | HostToolCallResult

export interface SpawnWorkerOptions {
  /** Executable to spawn (defaults to process.execPath). */
  command?: string
  /** Arguments to pass before entryPath (e.g. ['--import', 'tsx'] for source TS). */
  args?: string[]
  /** Worker entry file (e.g. dist/pi-worker.min.mjs or apps/runtime-worker/worker.ts). */
  entryPath: string
  /** Working directory for the worker process. */
  cwd?: string
  /** Environment variables for the worker process. */
  env?: NodeJS.ProcessEnv
  /** Timeout in ms to wait for initial `worker.ready` notification frame. Default 15000. */
  readyTimeoutMs?: number
  /** Optional stderr line/chunk observer. */
  onStderr?: (chunk: string) => void
  /** Optional bidirectional `host.tool_call` handler. */
  onToolCall?: HostToolCallHandler
}

export interface WorkerExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

const STREAM_NOTIFICATION_METHODS = new Set<string>([
  'run.delta',
  'run.thinking',
  'run.tool_call',
  'run.usage',
  'run.status',
  'run.done',
  'run.error',
])

/**
 * Node/TS supervisor client speaking the exact 4-byte big-endian uint32 framed
 * JSON-RPC 2.0 stdio protocol used by the Rust control plane.
 */
export class RuntimeWorkerClient {
  readonly process: ChildProcess
  readonly ready: WorkerReadyParams
  private readonly peer: FramedRpcPeer
  private readonly stderrChunks: string[] = []
  private readonly exitPromise: Promise<WorkerExitInfo>
  private readonly runListeners = new Map<string, Set<(event: RunStreamEvent) => void>>()
  private toolCallHandler?: HostToolCallHandler
  private exited = false

  private constructor(
    child: ChildProcess,
    peer: FramedRpcPeer,
    ready: WorkerReadyParams,
    stderrChunks: string[],
    exitPromise: Promise<WorkerExitInfo>,
    onToolCall?: HostToolCallHandler,
  ) {
    this.process = child
    this.peer = peer
    this.ready = ready
    this.stderrChunks = stderrChunks
    this.exitPromise = exitPromise
    this.toolCallHandler = onToolCall

    this.peer.handleRequest('host.tool_call', async rawParams => {
      if (!this.toolCallHandler) {
        throw new RpcError(RPC_ERROR_CODES.METHOD_NOT_FOUND, 'No host.tool_call handler registered')
      }
      return this.toolCallHandler(rawParams as HostToolCallParams)
    })

    this.peer.onAnyNotification((params, notification) => {
      if (!STREAM_NOTIFICATION_METHODS.has(notification.method)) return
      const event = params as RunStreamEvent
      if (!event || typeof event.runId !== 'string') return
      const listeners = this.runListeners.get(event.runId)
      if (!listeners) return
      for (const listener of [...listeners]) {
        listener(event)
      }
    })

    void this.exitPromise.then(() => {
      this.exited = true
      this.peer.close('Worker process exited')
    })
  }

  static async spawn(options: SpawnWorkerOptions): Promise<RuntimeWorkerClient> {
    const command = options.command ?? process.execPath
    const entryPath = resolve(options.entryPath)
    const args = [...(options.args ?? []), entryPath]
    const readyTimeoutMs = options.readyTimeoutMs ?? 15_000

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill('SIGKILL')
      throw new Error('Failed to acquire piped stdio streams for runtime worker')
    }

    const stderrChunks: string[] = []
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrChunks.push(text)
      options.onStderr?.(text)
    })

    const exitPromise = new Promise<WorkerExitInfo>(resolveExit => {
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal })
      })
    })

    const framingErrors: Error[] = []
    const peer = new FramedRpcPeer({
      input: child.stdout,
      output: child.stdin,
      idPrefix: 'h',
      onError(error) {
        framingErrors.push(error)
      },
    })

    const ready = await new Promise<WorkerReadyParams>((resolveReady, rejectReady) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        child.kill('SIGKILL')
        rejectReady(new Error(
          `Timed out waiting for worker.ready after ${readyTimeoutMs}ms. stderr:\n${stderrChunks.join('')}`,
        ))
      }, readyTimeoutMs)
      timer.unref()

      const offReady = peer.onNotification('worker.ready', params => {
        if (settled) return
        settled = true
        cleanup()
        resolveReady(params as WorkerReadyParams)
      })

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return
        settled = true
        cleanup()
        const errDetail = framingErrors.map(e => e.message).join('; ')
        rejectReady(new Error(
          `Worker exited before worker.ready (code=${code}, signal=${signal}). ${errDetail} stderr:\n${stderrChunks.join('')}`,
        ))
      }

      const onSpawnError = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        rejectReady(error)
      }

      const cleanup = () => {
        clearTimeout(timer)
        offReady()
        child.off('exit', onExit)
        child.off('error', onSpawnError)
      }

      child.once('exit', onExit)
      child.once('error', onSpawnError)
    })

    return new RuntimeWorkerClient(child, peer, ready, stderrChunks, exitPromise, options.onToolCall)
  }

  get pid(): number | undefined {
    return this.process.pid
  }

  get stderr(): string {
    return this.stderrChunks.join('')
  }

  get isExited(): boolean {
    return this.exited
  }

  onToolCall(handler: HostToolCallHandler): void {
    this.toolCallHandler = handler
  }

  onNotification<M extends WorkerNotificationMethod>(
    method: M,
    handler: (params: WorkerNotificationMap[M]) => void,
  ): () => void {
    return this.peer.onNotification(method, params => {
      handler(params as WorkerNotificationMap[M])
    })
  }

  onRunEvent(runId: string, handler: (event: RunStreamEvent) => void): () => void {
    let set = this.runListeners.get(runId)
    if (!set) {
      set = new Set()
      this.runListeners.set(runId, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
      if (set && set.size === 0) this.runListeners.delete(runId)
    }
  }

  handshake(params?: HandshakeParams): Promise<HandshakeResult> {
    return this.peer.call<HandshakeResult>('handshake', params ?? {})
  }

  ping(params?: PingParams): Promise<PingResult> {
    return this.peer.call<PingResult>('ping', params ?? {})
  }

  catalogModels(params?: CatalogModelsParams): Promise<CatalogModelsResult> {
    return this.peer.call<CatalogModelsResult>('catalog.models', params ?? {})
  }

  async turnStream(
    params: TurnStreamParams,
    onEvent?: (event: RunStreamEvent) => void,
  ): Promise<TurnStreamResult> {
    const off = onEvent ? this.onRunEvent(params.runId, onEvent) : undefined
    try {
      return await this.peer.call<TurnStreamResult>('turn.stream', params)
    } finally {
      off?.()
    }
  }

  async startRun(
    params: RunStartParams,
    onEvent?: (event: RunStreamEvent) => void,
  ): Promise<RunStartResult> {
    const off = onEvent ? this.onRunEvent(params.runId, onEvent) : undefined
    try {
      return await this.peer.call<RunStartResult>('run.start', params)
    } finally {
      off?.()
    }
  }

  cancelRun(runId: string, reason?: string): Promise<RunCancelResult> {
    return this.peer.call<RunCancelResult>('run.cancel', {
      runId,
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  async shutdown(timeoutMs = 10_000): Promise<{ result: ShutdownResult; exit: WorkerExitInfo }> {
    const result = await this.peer.call<ShutdownResult>('shutdown', { timeoutMs })
    const exit = await this.waitForExit(timeoutMs + 2_000)
    return { result, exit }
  }

  /**
   * Closes worker stdin (matching Rust's Windows/Unix liveness pipe) and awaits graceful exit.
   */
  async closeStdin(timeoutMs = 10_000): Promise<WorkerExitInfo> {
    this.process.stdin?.end()
    return this.waitForExit(timeoutMs)
  }

  /**
   * Forcefully terminates the worker process (e.g. simulating a sudden crash).
   */
  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<WorkerExitInfo> {
    if (!this.exited) {
      this.process.kill(signal)
    }
    return this.waitForExit(5_000)
  }

  async waitForExit(timeoutMs = 10_000): Promise<WorkerExitInfo> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.exitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Worker process did not exit within ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
