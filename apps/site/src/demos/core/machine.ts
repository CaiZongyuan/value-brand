import { createRealClock, type DemoClock } from './clock.ts'

export type DemoPhase =
  | 'idle'
  | 'triggered'
  | 'running'
  | 'preview'
  | 'result'
  | 'saved'
  | 'cancelled'
  | 'failed'

export interface DemoSnapshot<TDomain> {
  readonly phase: DemoPhase
  readonly runToken: number
  readonly stepIndex: number
  readonly errorCode: string | null
  readonly persisted: boolean
  readonly updatedAtMs: number
  readonly domain: TDomain
}

export const ALLOWED_PHASE_TRANSITIONS: Record<DemoPhase, ReadonlySet<DemoPhase>> = {
  idle: new Set(['triggered', 'preview', 'result', 'saved']),
  triggered: new Set(['running', 'cancelled', 'failed', 'idle']),
  running: new Set(['running', 'preview', 'result', 'cancelled', 'failed', 'idle']),
  preview: new Set(['running', 'result', 'cancelled', 'failed', 'idle']),
  result: new Set(['result', 'saved', 'triggered', 'idle']),
  saved: new Set(['result', 'saved', 'triggered', 'idle']),
  cancelled: new Set(['triggered', 'idle']),
  failed: new Set(['triggered', 'idle']),
}

export class DemoMachine<TDomain> {
  private state: DemoSnapshot<TDomain>
  private readonly clock: DemoClock
  private readonly listeners = new Set<() => void>()
  private readonly activeCancels = new Set<() => void>()

  constructor(initialDomain: TDomain, options?: { clock?: DemoClock; initialPhase?: DemoPhase; persisted?: boolean }) {
    this.clock = options?.clock ?? createRealClock()
    this.state = {
      phase: options?.initialPhase ?? 'idle',
      runToken: 0,
      stepIndex: 0,
      errorCode: null,
      persisted: options?.persisted ?? false,
      updatedAtMs: this.clock.now(),
      domain: initialDomain,
    }
  }

  getState(): DemoSnapshot<TDomain> {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit() {
    for (const listener of this.listeners) listener()
  }

  cancelPendingTimers() {
    for (const cancel of this.activeCancels) cancel()
    this.activeCancels.clear()
  }

  scheduleInRun(expectedToken: number, delayMs: number, fn: () => void) {
    const cancel = this.clock.schedule(delayMs, () => {
      this.activeCancels.delete(cancel)
      if (this.state.runToken !== expectedToken) return
      fn()
    })
    this.activeCancels.add(cancel)
  }

  beginRun(nextDomain: TDomain, nextPhase: DemoPhase = 'triggered'): number {
    this.cancelPendingTimers()
    const nextToken = this.state.runToken + 1
    this.state = {
      phase: nextPhase,
      runToken: nextToken,
      stepIndex: 0,
      errorCode: null,
      persisted: false,
      updatedAtMs: this.clock.now(),
      domain: nextDomain,
    }
    this.emit()
    return nextToken
  }

  transition(
    nextPhase: DemoPhase,
    patch?: Partial<Pick<DemoSnapshot<TDomain>, 'stepIndex' | 'errorCode' | 'persisted' | 'domain'>>,
  ) {
    if (nextPhase !== this.state.phase && !ALLOWED_PHASE_TRANSITIONS[this.state.phase].has(nextPhase)) {
      return
    }
    if (nextPhase === 'cancelled' || nextPhase === 'failed' || nextPhase === 'idle') {
      this.cancelPendingTimers()
    }
    const bumpToken = nextPhase === 'cancelled' || nextPhase === 'failed' || nextPhase === 'idle'
    this.state = {
      phase: nextPhase,
      runToken: bumpToken ? this.state.runToken + 1 : this.state.runToken,
      stepIndex: patch?.stepIndex ?? this.state.stepIndex,
      errorCode: patch?.errorCode !== undefined ? patch.errorCode : nextPhase === 'failed' ? this.state.errorCode : null,
      persisted: patch?.persisted ?? this.state.persisted,
      updatedAtMs: this.clock.now(),
      domain: patch?.domain ?? this.state.domain,
    }
    this.emit()
  }

  updateDomain(updater: (current: TDomain) => TDomain, opts?: { persisted?: boolean; phase?: DemoPhase }) {
    const nextPhase = opts?.phase ?? this.state.phase
    this.state = {
      ...this.state,
      phase: nextPhase,
      persisted: opts?.persisted ?? this.state.persisted,
      updatedAtMs: this.clock.now(),
      domain: updater(this.state.domain),
    }
    this.emit()
  }

  dispose() {
    this.cancelPendingTimers()
    this.listeners.clear()
  }
}
