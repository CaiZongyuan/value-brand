export type AppLifecycleState =
  | 'Installed'
  | 'Starting'
  | 'Active'
  | 'Suspended'
  | 'Dormant'
  | 'Failed'
  | 'Uninstalled'

export type AppLifecycleErrorCode =
  | 'NOT_INSTALLED'
  | 'INVALID_TRANSITION'
  | 'SESSION_INVALIDATED'
  | 'APP_SUSPENDED'
  | 'WATCHDOG_TIMEOUT'

export class AppLifecycleError extends Error {
  readonly code: AppLifecycleErrorCode
  readonly installationId: string

  constructor(code: AppLifecycleErrorCode, installationId: string, message: string) {
    super(message)
    this.name = 'AppLifecycleError'
    this.code = code
    this.installationId = installationId
  }
}

export type AppFrameHandle = {
  destroy: () => void
  onSuspend?: () => void
  onResume?: () => void
}

export type LifecycleEvent = {
  installationId: string
  previousState: AppLifecycleState | null
  state: AppLifecycleState
  reason?: string
  timestamp: number
}

export type AppLifecycleOptions = {
  /** Idle TTL before a Suspended warm view is destroyed into Dormant. Default: 30_000 ms. */
  suspendedTtlMs?: number
  /** Watchdog timeout for Starting -> Active. Default: 10_000 ms. */
  startTimeoutMs?: number
  /** Optional hook triggered during memory pressure eviction (e.g. dispose compiler/function workers). */
  onMemoryPressureEvict?: () => void
  /** Optional token generator (defaults to crypto.randomUUID). */
  createSessionToken?: () => string
}

type ManagedInstance = {
  installationId: string
  appId?: string
  releaseId?: string
  state: AppLifecycleState
  sessionToken: string | null
  handle?: AppFrameHandle
  subscriptions: Map<string, () => void>
  suspendedTimer?: ReturnType<typeof setTimeout>
  watchdogTimer?: ReturnType<typeof setTimeout>
  lastError?: string
  updatedAt: number
}

const ALLOWED_TRANSITIONS: Record<AppLifecycleState, ReadonlySet<AppLifecycleState>> = {
  Installed: new Set(['Starting', 'Uninstalled']),
  Starting: new Set(['Active', 'Failed', 'Dormant', 'Uninstalled']),
  Active: new Set(['Suspended', 'Dormant', 'Failed', 'Uninstalled']),
  Suspended: new Set(['Active', 'Dormant', 'Uninstalled']),
  Dormant: new Set(['Starting', 'Uninstalled']),
  Failed: new Set(['Starting', 'Dormant', 'Uninstalled']),
  Uninstalled: new Set(),
}

function defaultToken(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Formal App Runtime Lifecycle State Machine:
 *   Installed -> Starting -> Active -> Suspended -> Dormant -> Uninstalled
 *   Starting -> Failed -> Dormant
 *
 * Enforces:
 * - Max 1 Active view (activating another suspends the previous Active view)
 * - Max 1 warm Suspended view (suspending a second view evicts the older Suspended view to Dormant)
 * - 30s idle destroy on Suspended views
 * - Immediate eviction of Suspended views on memory pressure
 * - Immediate bridge subscription pause/unsubscribe on Active -> Suspended (and terminal/dormant transitions)
 * - Per-session cryptographic token invalidation so dead/suspended frames cannot issue bridge RPCs
 * - Start watchdog timeout and immediate forceStop(installationId)
 */
export class AppLifecycleManager {
  private readonly instances = new Map<string, ManagedInstance>()
  private readonly listeners = new Set<(event: LifecycleEvent) => void>()
  private readonly suspendedTtlMs: number
  private readonly startTimeoutMs: number
  private readonly onMemoryPressureEvict?: () => void
  private readonly createSessionToken: () => string
  private subSeq = 0

  constructor(options: AppLifecycleOptions = {}) {
    this.suspendedTtlMs = options.suspendedTtlMs ?? 30_000
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000
    this.onMemoryPressureEvict = options.onMemoryPressureEvict
    this.createSessionToken = options.createSessionToken ?? defaultToken
  }

  subscribe(listener: (event: LifecycleEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(installationId: string, previousState: AppLifecycleState | null, state: AppLifecycleState, reason?: string): void {
    const event: LifecycleEvent = { installationId, previousState, state, reason, timestamp: Date.now() }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Observers must never break lifecycle state transitions.
      }
    }
  }

  private require(installationId: string): ManagedInstance {
    const inst = this.instances.get(installationId)
    if (!inst) {
      throw new AppLifecycleError('NOT_INSTALLED', installationId, `Installation "${installationId}" is not registered.`)
    }
    return inst
  }

  private assertTransition(inst: ManagedInstance, next: AppLifecycleState): void {
    if (!ALLOWED_TRANSITIONS[inst.state].has(next)) {
      throw new AppLifecycleError(
        'INVALID_TRANSITION',
        inst.installationId,
        `Invalid lifecycle transition for "${inst.installationId}": ${inst.state} -> ${next}`,
      )
    }
  }

  private clearTimers(inst: ManagedInstance): void {
    if (inst.suspendedTimer !== undefined) {
      clearTimeout(inst.suspendedTimer)
      inst.suspendedTimer = undefined
    }
    if (inst.watchdogTimer !== undefined) {
      clearTimeout(inst.watchdogTimer)
      inst.watchdogTimer = undefined
    }
  }

  private unsubscribeAll(inst: ManagedInstance): void {
    if (inst.subscriptions.size === 0) return
    const callbacks = Array.from(inst.subscriptions.values())
    inst.subscriptions.clear()
    for (const unsubscribe of callbacks) {
      try {
        unsubscribe()
      } catch {
        // Best-effort subscription cleanup.
      }
    }
  }

  private destroyHandle(inst: ManagedInstance): void {
    const handle = inst.handle
    inst.handle = undefined
    if (handle) {
      try {
        handle.destroy()
      } catch {
        // Best-effort frame cleanup.
      }
    }
  }

  install(installationId: string, meta?: { appId?: string; releaseId?: string }): AppLifecycleState {
    const existing = this.instances.get(installationId)
    if (existing && existing.state !== 'Uninstalled') {
      return existing.state
    }
    const inst: ManagedInstance = {
      installationId,
      appId: meta?.appId,
      releaseId: meta?.releaseId,
      state: 'Installed',
      sessionToken: null,
      subscriptions: new Map(),
      updatedAt: Date.now(),
    }
    this.instances.set(installationId, inst)
    this.emit(installationId, existing?.state ?? null, 'Installed', 'installed')
    return inst.state
  }

  start(installationId: string, handle?: AppFrameHandle): { sessionToken: string } {
    const inst = this.require(installationId)
    this.assertTransition(inst, 'Starting')
    this.clearTimers(inst)
    this.unsubscribeAll(inst)
    this.destroyHandle(inst)

    const previous = inst.state
    const sessionToken = this.createSessionToken()
    inst.state = 'Starting'
    inst.sessionToken = sessionToken
    inst.handle = handle
    inst.lastError = undefined
    inst.updatedAt = Date.now()

    inst.watchdogTimer = setTimeout(() => {
      if (inst.state === 'Starting' && inst.sessionToken === sessionToken) {
        this.fail(installationId, 'App start watchdog timed out')
      }
    }, this.startTimeoutMs)

    this.emit(installationId, previous, 'Starting', 'start')
    return { sessionToken }
  }

  attachHandle(installationId: string, sessionToken: string, handle: AppFrameHandle): void {
    const inst = this.require(installationId)
    if (inst.sessionToken !== sessionToken || (inst.state !== 'Starting' && inst.state !== 'Active')) {
      try {
        handle.destroy()
      } catch {
        // Already invalidated.
      }
      throw new AppLifecycleError('SESSION_INVALIDATED', installationId, 'Cannot attach handle to an invalidated session.')
    }
    inst.handle = handle
  }

  activate(installationId: string, sessionToken: string): void {
    const inst = this.require(installationId)
    if (inst.sessionToken !== sessionToken) {
      throw new AppLifecycleError('SESSION_INVALIDATED', installationId, 'Session token mismatch during activation.')
    }
    this.assertTransition(inst, 'Active')

    // Enforce max 1 Active view: suspend any other currently Active view first.
    for (const other of this.instances.values()) {
      if (other.installationId !== installationId && other.state === 'Active') {
        this.suspend(other.installationId, 'displaced-by-active')
      }
    }

    this.clearTimers(inst)
    const previous = inst.state
    inst.state = 'Active'
    inst.updatedAt = Date.now()
    this.emit(installationId, previous, 'Active', 'activated')
  }

  suspend(installationId: string, reason = 'suspended'): void {
    const inst = this.require(installationId)
    if (inst.state === 'Suspended') return
    this.assertTransition(inst, 'Suspended')

    // Enforce max 1 warm Suspended view: immediately evict any previously suspended view to Dormant.
    for (const other of this.instances.values()) {
      if (other.installationId !== installationId && other.state === 'Suspended') {
        this.evictToDormant(other, 'max-suspended-eviction')
      }
    }

    this.clearTimers(inst)
    // CRITICAL: Immediately pause/unsubscribe all bridge subscriptions on Active -> Suspended.
    this.unsubscribeAll(inst)
    try {
      inst.handle?.onSuspend?.()
    } catch {
      // Ignore observer error.
    }

    const previous = inst.state
    inst.state = 'Suspended'
    inst.updatedAt = Date.now()

    // Start 30s idle destroy timer.
    inst.suspendedTimer = setTimeout(() => {
      if (inst.state === 'Suspended') {
        this.evictToDormant(inst, 'idle-ttl-expired')
      }
    }, this.suspendedTtlMs)

    this.emit(installationId, previous, 'Suspended', reason)
  }

  resume(installationId: string): { sessionToken: string } {
    const inst = this.require(installationId)
    this.assertTransition(inst, 'Active')
    if (!inst.sessionToken) {
      throw new AppLifecycleError('SESSION_INVALIDATED', installationId, 'Cannot resume an installation without a live session.')
    }

    // Suspend any other currently Active view before promoting this Suspended view back to Active.
    for (const other of this.instances.values()) {
      if (other.installationId !== installationId && other.state === 'Active') {
        this.suspend(other.installationId, 'displaced-by-resume')
      }
    }

    this.clearTimers(inst)
    const previous = inst.state
    inst.state = 'Active'
    inst.updatedAt = Date.now()
    try {
      inst.handle?.onResume?.()
    } catch {
      // Ignore observer error.
    }
    this.emit(installationId, previous, 'Active', 'resumed')
    return { sessionToken: inst.sessionToken }
  }

  fail(installationId: string, error = 'App runtime failure'): void {
    const inst = this.require(installationId)
    if (inst.state === 'Failed') return
    this.assertTransition(inst, 'Failed')
    this.clearTimers(inst)
    this.unsubscribeAll(inst)
    // Invalidate session token and destroy frame so failed frames cannot issue RPCs.
    inst.sessionToken = null
    this.destroyHandle(inst)

    const previous = inst.state
    inst.state = 'Failed'
    inst.lastError = error
    inst.updatedAt = Date.now()
    this.emit(installationId, previous, 'Failed', error)
  }

  private evictToDormant(inst: ManagedInstance, reason: string): void {
    if (inst.state === 'Dormant') return
    this.clearTimers(inst)
    this.unsubscribeAll(inst)
    inst.sessionToken = null
    this.destroyHandle(inst)

    const previous = inst.state
    inst.state = 'Dormant'
    inst.updatedAt = Date.now()
    this.emit(inst.installationId, previous, 'Dormant', reason)
  }

  dormant(installationId: string, reason = 'dormant'): void {
    const inst = this.require(installationId)
    if (inst.state === 'Dormant') return
    this.assertTransition(inst, 'Dormant')
    this.evictToDormant(inst, reason)
  }

  /**
   * Immediately terminates the frame, unsubscribes all bridge listeners, invalidates the session token,
   * and moves the installation to Dormant regardless of whether it was Starting, Active, Suspended, or Failed.
   */
  forceStop(installationId: string): void {
    const inst = this.require(installationId)
    if (inst.state === 'Uninstalled' || inst.state === 'Installed') return
    this.evictToDormant(inst, 'force-stop')
  }

  uninstall(installationId: string): void {
    const inst = this.require(installationId)
    if (inst.state === 'Uninstalled') return
    this.clearTimers(inst)
    this.unsubscribeAll(inst)
    inst.sessionToken = null
    this.destroyHandle(inst)

    const previous = inst.state
    inst.state = 'Uninstalled'
    inst.updatedAt = Date.now()
    this.emit(installationId, previous, 'Uninstalled', 'uninstalled')
  }

  /**
   * Immediately evicts all warm Suspended views to Dormant under memory pressure.
   */
  onMemoryPressure(): string[] {
    const evicted: string[] = []
    for (const inst of this.instances.values()) {
      if (inst.state === 'Suspended') {
        this.evictToDormant(inst, 'memory-pressure')
        evicted.push(inst.installationId)
      }
    }
    try {
      this.onMemoryPressureEvict?.()
    } catch {
      // Best-effort external worker cleanup.
    }
    return evicted
  }

  /**
   * Registers a bridge subscription bound to an active/starting session.
   * Automatically unsubscribed the instant the installation transitions to Suspended, Dormant, Failed, or Uninstalled.
   */
  registerSubscription(installationId: string, sessionToken: string, unsubscribe: () => void): () => void {
    this.assertRpcAllowed(installationId, sessionToken)
    const inst = this.require(installationId)
    const subId = `lsub_${++this.subSeq}`
    inst.subscriptions.set(subId, unsubscribe)
    return () => {
      const fn = inst.subscriptions.get(subId)
      if (!fn) return
      inst.subscriptions.delete(subId)
      fn()
    }
  }

  isSessionValid(installationId: string, sessionToken: string): boolean {
    const inst = this.instances.get(installationId)
    if (!inst || !sessionToken) return false
    return inst.sessionToken === sessionToken && (inst.state === 'Starting' || inst.state === 'Active')
  }

  /**
   * Gate called on every inbound bridge RPC from a frame.
   * Rejects dead, dormant, failed, uninstalled, stale-token, and suspended frames.
   */
  assertRpcAllowed(installationId: string, sessionToken: string): void {
    const inst = this.instances.get(installationId)
    if (!inst) {
      throw new AppLifecycleError('NOT_INSTALLED', installationId, 'Unknown installation.')
    }
    if (inst.state === 'Suspended') {
      throw new AppLifecycleError('APP_SUSPENDED', installationId, 'Bridge RPC rejected while app is Suspended.')
    }
    if (!sessionToken || inst.sessionToken !== sessionToken || (inst.state !== 'Starting' && inst.state !== 'Active')) {
      throw new AppLifecycleError('SESSION_INVALIDATED', installationId, 'Bridge RPC rejected: session is closed or invalidated.')
    }
  }

  getState(installationId: string): AppLifecycleState | undefined {
    return this.instances.get(installationId)?.state
  }

  getActiveInstallationId(): string | null {
    for (const inst of this.instances.values()) {
      if (inst.state === 'Active') return inst.installationId
    }
    return null
  }

  getSuspendedInstallationId(): string | null {
    for (const inst of this.instances.values()) {
      if (inst.state === 'Suspended') return inst.installationId
    }
    return null
  }

  getSubscriptionCount(installationId: string): number {
    return this.instances.get(installationId)?.subscriptions.size ?? 0
  }

  snapshot(): Array<{
    installationId: string
    appId?: string
    releaseId?: string
    state: AppLifecycleState
    hasLiveSession: boolean
    activeSubscriptions: number
    lastError?: string
  }> {
    return Array.from(this.instances.values(), inst => ({
      installationId: inst.installationId,
      appId: inst.appId,
      releaseId: inst.releaseId,
      state: inst.state,
      hasLiveSession: inst.sessionToken !== null,
      activeSubscriptions: inst.subscriptions.size,
      ...(inst.lastError ? { lastError: inst.lastError } : {}),
    }))
  }

  disposeAll(): void {
    for (const inst of this.instances.values()) {
      this.clearTimers(inst)
      this.unsubscribeAll(inst)
      inst.sessionToken = null
      this.destroyHandle(inst)
    }
    this.instances.clear()
  }
}
