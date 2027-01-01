import { Console } from 'node:console'
import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  MAX_FRAME_BYTES,
  RPC_ERROR_CODES,
  RpcError,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './protocol.ts'

const HEADER_BYTES = 4
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export class FramingError extends Error {
  readonly code: 'EMPTY_FRAME' | 'FRAME_TOO_LARGE' | 'INVALID_UTF8' | 'INVALID_JSON'

  constructor(code: 'EMPTY_FRAME' | 'FRAME_TOO_LARGE' | 'INVALID_UTF8' | 'INVALID_JSON', message: string) {
    super(message)
    this.name = 'FramingError'
    this.code = code
  }
}

export interface RawWriteTarget {
  write(chunk: Uint8Array, cb?: (error?: Error | null) => void): boolean
  once(event: 'drain' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown
  off(event: 'drain' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown
  readonly destroyed?: boolean
  readonly writableEnded?: boolean
}

/**
 * Hijacks process.stdout and global console methods at worker startup so no
 * third-party library or stray console.log can ever corrupt length-prefixed
 * protocol frames on fd 1. Returns a RawWriteTarget bound to the real stdout.
 */
export function installStdioGuard(): RawWriteTarget {
  const stdout = process.stdout
  const stderr = process.stderr
  const rawWrite = stdout.write.bind(stdout) as (
    chunk: Uint8Array,
    cb?: (error?: Error | null) => void,
  ) => boolean

  const stderrConsole = new Console({ stdout: stderr, stderr, colorMode: false })
  console.log = stderrConsole.log.bind(stderrConsole)
  console.info = stderrConsole.info.bind(stderrConsole)
  console.warn = stderrConsole.warn.bind(stderrConsole)
  console.error = stderrConsole.error.bind(stderrConsole)
  console.debug = stderrConsole.debug.bind(stderrConsole)
  console.trace = stderrConsole.trace.bind(stderrConsole)
  console.dir = stderrConsole.dir.bind(stderrConsole)

  // Redirect any direct process.stdout.write() calls from libraries to stderr.
  const redirectWrite: typeof stdout.write = function redirectedStdoutWrite(
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean {
    if (typeof encodingOrCb === 'function') {
      return stderr.write(chunk, encodingOrCb)
    }
    if (typeof chunk === 'string' && encodingOrCb !== undefined) {
      return stderr.write(chunk, encodingOrCb, cb)
    }
    return stderr.write(chunk, cb)
  }
  Object.defineProperty(stdout, 'write', {
    value: redirectWrite,
    writable: true,
    configurable: true,
  })

  return {
    write: (chunk, cb) => rawWrite(chunk, cb),
    once: (event, listener) => stdout.once(event, listener),
    off: (event, listener) => stdout.off(event, listener),
    get destroyed() {
      return stdout.destroyed
    },
    get writableEnded() {
      return stdout.writableEnded
    },
  }
}

export function encodeFrame(message: unknown, maxFrameBytes = MAX_FRAME_BYTES): Buffer {
  const json = JSON.stringify(message)
  if (json === undefined) {
    throw new FramingError('INVALID_JSON', 'Cannot encode undefined JSON-RPC message')
  }
  const payload = Buffer.from(json, 'utf8')
  if (payload.byteLength === 0) {
    throw new FramingError('EMPTY_FRAME', 'Refusing to encode empty protocol frame')
  }
  if (payload.byteLength > maxFrameBytes) {
    throw new FramingError(
      'FRAME_TOO_LARGE',
      `Frame payload of ${payload.byteLength} bytes exceeds max ${maxFrameBytes} bytes`,
    )
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  payload.copy(frame, HEADER_BYTES)
  return frame
}

/**
 * Incremental 4-byte big-endian uint32 length-prefixed UTF-8 JSON frame decoder.
 * Handles arbitrary chunk splits, coalesced frames, and fail-fast frame length checks.
 */
export class FrameDecoder {
  private readonly maxFrameBytes: number
  private chunks: Buffer[] = []
  private headOffset = 0
  private bufferedBytes = 0
  private expectedLength: number | null = null

  constructor(maxFrameBytes = MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  get pendingBytes(): number {
    return this.bufferedBytes
  }

  push(chunk: Buffer | Uint8Array): JsonRpcMessage[] {
    if (chunk.byteLength === 0) return []
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    this.chunks.push(buf)
    this.bufferedBytes += buf.byteLength

    const messages: JsonRpcMessage[] = []
    while (true) {
      if (this.expectedLength === null) {
        if (this.bufferedBytes < HEADER_BYTES) break
        const header = this.consume(HEADER_BYTES)
        const length = header.readUInt32BE(0)
        if (length === 0) {
          this.reset()
          throw new FramingError('EMPTY_FRAME', 'Received 0-byte framed message')
        }
        if (length > this.maxFrameBytes) {
          this.reset()
          throw new FramingError(
            'FRAME_TOO_LARGE',
            `Received frame length ${length} exceeding max ${this.maxFrameBytes} bytes`,
          )
        }
        this.expectedLength = length
      }

      if (this.bufferedBytes < this.expectedLength) break
      const payload = this.consume(this.expectedLength)
      this.expectedLength = null

      let text: string
      try {
        text = utf8Decoder.decode(payload)
      } catch {
        throw new FramingError('INVALID_UTF8', 'Received invalid UTF-8 payload in protocol frame')
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new FramingError(
          'INVALID_JSON',
          `Received invalid JSON payload in protocol frame: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      messages.push(parsed as JsonRpcMessage)
    }

    return messages
  }

  reset(): void {
    this.chunks = []
    this.headOffset = 0
    this.bufferedBytes = 0
    this.expectedLength = null
  }

  private consume(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0)
    const first = this.chunks[0]
    const firstRemaining = first.byteLength - this.headOffset

    if (firstRemaining >= length) {
      const slice = first.subarray(this.headOffset, this.headOffset + length)
      this.headOffset += length
      this.bufferedBytes -= length
      if (this.headOffset === first.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
      return slice
    }

    const out = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length) {
      const current = this.chunks[0]
      const available = current.byteLength - this.headOffset
      const take = Math.min(available, length - copied)
      current.copy(out, copied, this.headOffset, this.headOffset + take)
      copied += take
      this.headOffset += take
      this.bufferedBytes -= take
      if (this.headOffset === current.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    return out
  }
}

/**
 * FIFO, backpressure-safe binary frame writer.
 */
export class FrameWriter {
  private readonly target: RawWriteTarget
  private readonly maxFrameBytes: number
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  constructor(target: RawWriteTarget | Writable, maxFrameBytes = MAX_FRAME_BYTES) {
    this.target = target as RawWriteTarget
    this.maxFrameBytes = maxFrameBytes
  }

  writeMessage(message: unknown): Promise<void> {
    const frame = encodeFrame(message, this.maxFrameBytes)
    const task = this.tail.then(() => this.writeFrame(frame))
    this.tail = task.catch(() => undefined)
    return task
  }

  flush(): Promise<void> {
    return this.tail
  }

  markClosed(): void {
    this.closed = true
  }

  private writeFrame(frame: Buffer): Promise<void> {
    if (this.closed || this.target.destroyed || this.target.writableEnded) {
      return Promise.reject(new Error('Protocol output stream is closed'))
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let writeCallbackDone = false
      let needsDrain = false
      let drained = false

      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve()
      }

      const checkDone = () => {
        if (writeCallbackDone && (!needsDrain || drained)) {
          finish()
        }
      }

      const onDrain = () => {
        drained = true
        checkDone()
      }
      const onError = (error: unknown) => {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
      const onClose = () => {
        if (!writeCallbackDone || (needsDrain && !drained)) {
          finish(new Error('Protocol output stream closed before write drained'))
        }
      }
      const cleanup = () => {
        this.target.off('drain', onDrain)
        this.target.off('error', onError)
        this.target.off('close', onClose)
      }

      this.target.once('error', onError)
      this.target.once('close', onClose)

      let ok: boolean
      try {
        ok = this.target.write(frame, error => {
          if (error) {
            finish(error)
            return
          }
          writeCallbackDone = true
          checkDone()
        })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
        return
      }

      if (!ok) {
        needsDrain = true
        this.target.once('drain', onDrain)
      } else {
        checkDone()
      }
    })
  }
}

export type RequestHandler = (
  params: unknown,
  request: JsonRpcRequest,
) => Promise<unknown> | unknown

export type NotificationHandler = (
  params: unknown,
  notification: JsonRpcNotification,
) => void | Promise<void>

export interface FramedRpcPeerOptions {
  input: Readable
  output: RawWriteTarget | Writable
  idPrefix?: string
  maxFrameBytes?: number
  onEof?: () => void
  onError?: (error: Error) => void
}

interface PendingOutboundCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/**
 * Full-duplex multiplexed JSON-RPC 2.0 peer over length-prefixed stdio streams.
 * Supports concurrent bidirectional requests, responses, and notifications.
 */
export class FramedRpcPeer {
  private readonly input: Readable
  private readonly writer: FrameWriter
  private readonly decoder: FrameDecoder
  private readonly idPrefix: string
  private readonly requestHandlers = new Map<string, RequestHandler>()
  private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>()
  private readonly anyNotificationHandlers = new Set<NotificationHandler>()
  private readonly pendingCalls = new Map<string, PendingOutboundCall>()
  private readonly onEof?: () => void
  private readonly onError?: (error: Error) => void
  private nextSeq = 1
  private closed = false
  private eofNotified = false

  constructor(options: FramedRpcPeerOptions) {
    this.input = options.input
    this.writer = new FrameWriter(options.output, options.maxFrameBytes)
    this.decoder = new FrameDecoder(options.maxFrameBytes)
    this.idPrefix = options.idPrefix ?? ''
    this.onEof = options.onEof
    this.onError = options.onError

    this.input.on('data', this.handleData)
    this.input.on('end', this.handleEof)
    this.input.on('close', this.handleEof)
    this.input.on('error', this.handleInputError)
  }

  handleRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler)
  }

  onNotification(method: string, handler: NotificationHandler): () => void {
    let set = this.notificationHandlers.get(method)
    if (!set) {
      set = new Set()
      this.notificationHandlers.set(method, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
      if (set && set.size === 0) this.notificationHandlers.delete(method)
    }
  }

  onAnyNotification(handler: NotificationHandler): () => void {
    this.anyNotificationHandlers.add(handler)
    return () => {
      this.anyNotificationHandlers.delete(handler)
    }
  }

  async call<R = unknown>(
    method: string,
    params?: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<R> {
    if (this.closed) {
      throw new RpcError(RPC_ERROR_CODES.INTERNAL_ERROR, 'RPC transport is closed')
    }
    options?.signal?.throwIfAborted()

    const seq = this.nextSeq++
    const id: JsonRpcId = this.idPrefix ? `${this.idPrefix}:${seq}` : seq
    const key = String(id)

    return new Promise<R>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let abortDisposable: Disposable | undefined

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        abortDisposable?.[Symbol.dispose]()
        this.pendingCalls.delete(key)
      }

      if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup()
          reject(new RpcError(RPC_ERROR_CODES.INTERNAL_ERROR, `RPC call ${method} timed out after ${options.timeoutMs}ms`))
        }, options.timeoutMs)
        timer.unref()
      }

      if (options?.signal) {
        abortDisposable = addAbortListener(options.signal, () => {
          cleanup()
          const reason = options.signal!.reason
          reject(reason instanceof Error ? reason : new DOMException('RPC call aborted', 'AbortError'))
        })
      }

      this.pendingCalls.set(key, {
        resolve: value => resolve(value as R),
        reject,
        cleanup,
      })

      const request: JsonRpcRequest = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }

      this.writer.writeMessage(request).catch(error => {
        const pending = this.pendingCalls.get(key)
        if (!pending) return
        pending.cleanup()
        pending.reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  notify(method: string, params?: unknown): Promise<void> {
    if (this.closed) return Promise.resolve()
    const message: JsonRpcNotification = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params }
    return this.writer.writeMessage(message).catch(() => undefined)
  }

  flush(): Promise<void> {
    return this.writer.flush()
  }

  close(reason = 'RPC transport closed'): void {
    if (this.closed) return
    this.closed = true
    this.writer.markClosed()
    this.input.off('data', this.handleData)
    this.input.off('end', this.handleEof)
    this.input.off('close', this.handleEof)
    this.input.off('error', this.handleInputError)
    const error = new Error(reason)
    for (const pending of [...this.pendingCalls.values()]) {
      pending.cleanup()
      pending.reject(error)
    }
  }

  private readonly handleData = (chunk: Buffer | Uint8Array | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    let messages: JsonRpcMessage[]
    try {
      messages = this.decoder.push(buf)
    } catch (error) {
      const framingErr = error instanceof Error ? error : new Error(String(error))
      if (error instanceof FramingError && error.code === 'INVALID_JSON') {
        void this.sendError(null, { code: RPC_ERROR_CODES.PARSE_ERROR, message: error.message })
      }
      this.onError?.(framingErr)
      return
    }

    for (const message of messages) {
      this.dispatch(message)
    }
  }

  private readonly handleEof = () => {
    if (this.eofNotified) return
    this.eofNotified = true
    const error = new Error('RPC input stream closed (EOF)')
    for (const pending of [...this.pendingCalls.values()]) {
      pending.cleanup()
      pending.reject(error)
    }
    this.onEof?.()
  }

  private readonly handleInputError = (error: Error) => {
    this.onError?.(error)
  }

  private dispatch(message: JsonRpcMessage): void {
    if (isJsonRpcRequest(message)) {
      void this.dispatchRequest(message)
      return
    }
    if (isJsonRpcNotification(message)) {
      this.dispatchNotification(message)
      return
    }
    if (isJsonRpcResponse(message)) {
      this.dispatchResponse(message)
      return
    }
    void this.sendError(null, {
      code: RPC_ERROR_CODES.INVALID_REQUEST,
      message: 'Invalid JSON-RPC 2.0 frame',
    })
  }

  private async dispatchRequest(request: JsonRpcRequest): Promise<void> {
    const handler = this.requestHandlers.get(request.method)
    if (!handler) {
      await this.sendError(request.id, {
        code: RPC_ERROR_CODES.METHOD_NOT_FOUND,
        message: `Method not found: ${request.method}`,
      })
      return
    }

    try {
      const result = await handler(request.params, request)
      await this.writer.writeMessage({
        jsonrpc: '2.0',
        id: request.id,
        result: result ?? null,
      })
    } catch (error) {
      const errObj: JsonRpcErrorObject = error instanceof RpcError
        ? { code: error.code, message: error.message, ...(error.data !== undefined && { data: error.data }) }
        : {
          code: RPC_ERROR_CODES.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error),
        }
      await this.sendError(request.id, errObj)
    }
  }

  private dispatchNotification(notification: JsonRpcNotification): void {
    const specific = this.notificationHandlers.get(notification.method)
    if (specific) {
      for (const handler of [...specific]) {
        void Promise.resolve(handler(notification.params, notification)).catch(error => {
          this.onError?.(error instanceof Error ? error : new Error(String(error)))
        })
      }
    }
    for (const handler of [...this.anyNotificationHandlers]) {
      void Promise.resolve(handler(notification.params, notification)).catch(error => {
        this.onError?.(error instanceof Error ? error : new Error(String(error)))
      })
    }
  }

  private dispatchResponse(response: JsonRpcResponse): void {
    if (response.id === null) return
    const key = String(response.id)
    const pending = this.pendingCalls.get(key)
    if (!pending) return
    pending.cleanup()
    if ('error' in response) {
      pending.reject(new RpcError(response.error.code, response.error.message, response.error.data))
    } else {
      pending.resolve(response.result)
    }
  }

  private sendError(id: JsonRpcId | null, error: JsonRpcErrorObject): Promise<void> {
    if (this.closed) return Promise.resolve()
    return this.writer.writeMessage({ jsonrpc: '2.0', id, error }).catch(() => undefined)
  }
}
