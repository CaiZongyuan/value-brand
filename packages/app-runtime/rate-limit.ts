export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024
export const MAX_BRIDGE_MESSAGE_BYTES = MAX_PAYLOAD_BYTES + 1024

export type OpRateCategory = 'read' | 'write' | 'action'

export type FrameRateLimitOptions = {
  readsPerSecond?: number
  readBurst?: number
  writesPerSecond?: number
  writeBurst?: number
  actionsPerSecond?: number
  actionBurst?: number
  now?: () => number
}

export type RateLimitDecision = {
  allowed: boolean
  category: OpRateCategory
  remaining: number
  retryAfterMs: number
}

const encoder = new TextEncoder()

/**
 * Returns exact UTF-8 byte length of a string.
 */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

/**
 * Fast-path + exact UTF-8 byte-length limit check.
 */
export function fitsUtf8Limit(text: string, maxBytes: number = MAX_PAYLOAD_BYTES): boolean {
  if (typeof text !== 'string') return false
  // Each UTF-16 code unit produces at least 1 UTF-8 byte, so text.length > maxBytes is guaranteed oversized.
  if (text.length > maxBytes) return false
  // Each UTF-16 code unit produces at most 3 UTF-8 bytes (surrogate pairs: 2 units -> 4 bytes <= 6).
  if (text.length * 3 <= maxBytes) return true
  return encoder.encode(text).byteLength <= maxBytes
}

export function assertUtf8Limit(
  text: string,
  maxBytes: number = MAX_PAYLOAD_BYTES,
  message = `Payload exceeds ${maxBytes} UTF-8 byte limit.`,
): void {
  if (!fitsUtf8Limit(text, maxBytes)) {
    throw new Error(message)
  }
}

const WRITE_OPS = new Set([
  'state.set',
  'db.put',
  'db.delete',
  'files.write',
  'files.remove',
  'app.db.insert',
  'app.db.put',
  'app.db.update',
  'app.db.delete',
  'app.db.batch',
  'app.files.write',
  'app.files.remove',
])

const ACTION_OPS = new Set([
  'server',
  'plugin',
  'app.action.invoke',
  'app.plugin.invoke',
])

export function classifyOp(op: string): OpRateCategory {
  if (WRITE_OPS.has(op)) return 'write'
  if (ACTION_OPS.has(op)) return 'action'
  return 'read'
}

class TokenBucket {
  private tokens: number
  private lastRefillMs: number

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity
    this.lastRefillMs = now()
  }

  private refill(): void {
    const current = this.now()
    const elapsedMs = Math.max(0, current - this.lastRefillMs)
    if (elapsedMs === 0) return
    const added = (elapsedMs / 1000) * this.refillPerSecond
    this.tokens = Math.min(this.capacity, this.tokens + added)
    this.lastRefillMs = current
  }

  consume(cost = 1): { allowed: boolean; remaining: number; retryAfterMs: number } {
    this.refill()
    if (this.tokens >= cost) {
      this.tokens -= cost
      return { allowed: true, remaining: Math.floor(this.tokens), retryAfterMs: 0 }
    }
    const deficit = cost - this.tokens
    const retryAfterMs = this.refillPerSecond > 0 ? Math.ceil((deficit / this.refillPerSecond) * 1000) : 1000
    return { allowed: false, remaining: 0, retryAfterMs }
  }

  reset(): void {
    this.tokens = this.capacity
    this.lastRefillMs = this.now()
  }
}

/**
 * Per-frame host token-bucket rate limiter protecting storage, bridge, and action execution.
 * Defaults: 200 reads/s, 60 writes/s burst, 20 actions/s burst.
 */
export class FrameRateLimiter {
  private readonly buckets: Record<OpRateCategory, TokenBucket>

  constructor(options: FrameRateLimitOptions = {}) {
    const now = options.now ?? (() => Date.now())
    const readsPerSecond = options.readsPerSecond ?? 200
    const readBurst = options.readBurst ?? readsPerSecond
    const writesPerSecond = options.writesPerSecond ?? 60
    const writeBurst = options.writeBurst ?? writesPerSecond
    const actionsPerSecond = options.actionsPerSecond ?? 20
    const actionBurst = options.actionBurst ?? actionsPerSecond

    this.buckets = {
      read: new TokenBucket(readBurst, readsPerSecond, now),
      write: new TokenBucket(writeBurst, writesPerSecond, now),
      action: new TokenBucket(actionBurst, actionsPerSecond, now),
    }
  }

  consume(categoryOrOp: OpRateCategory | string, cost = 1): RateLimitDecision {
    const category: OpRateCategory =
      categoryOrOp === 'read' || categoryOrOp === 'write' || categoryOrOp === 'action'
        ? categoryOrOp
        : classifyOp(categoryOrOp)
    const decision = this.buckets[category].consume(cost)
    return { ...decision, category }
  }

  reset(): void {
    this.buckets.read.reset()
    this.buckets.write.reset()
    this.buckets.action.reset()
  }
}
