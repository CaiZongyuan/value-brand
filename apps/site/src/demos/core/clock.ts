export interface DemoClock {
  now(): number
  schedule(delayMs: number, fn: () => void): () => void
}

export function createRealClock(): DemoClock {
  return {
    now: () => Date.now(),
    schedule(delayMs, fn) {
      const id = globalThis.setTimeout(fn, Math.max(0, delayMs))
      return () => globalThis.clearTimeout(id)
    },
  }
}

export interface ManualDemoClock extends DemoClock {
  advance(ms: number): void
  runAll(): void
  pendingCount(): number
}

export function createManualClock(startMs = 1_798_761_600_000): ManualDemoClock {
  let current = startMs
  let seq = 0
  const queue = new Map<number, { at: number; fn: () => void }>()

  return {
    now: () => current,
    schedule(delayMs, fn) {
      const id = ++seq
      queue.set(id, { at: current + Math.max(0, delayMs), fn })
      return () => {
        queue.delete(id)
      }
    },
    advance(ms) {
      const target = current + Math.max(0, ms)
      while (true) {
        let nextEntry: [number, { at: number; fn: () => void }] | undefined
        for (const entry of queue.entries()) {
          if (entry[1].at > target) continue
          if (
            !nextEntry ||
            entry[1].at < nextEntry[1].at ||
            (entry[1].at === nextEntry[1].at && entry[0] < nextEntry[0])
          ) {
            nextEntry = entry
          }
        }
        if (!nextEntry) break
        const [id, task] = nextEntry
        queue.delete(id)
        current = task.at
        task.fn()
      }
      current = target
    },
    runAll() {
      let guard = 0
      while (queue.size > 0 && guard < 1_000) {
        guard++
        let earliest = Infinity
        for (const task of queue.values()) {
          if (task.at < earliest) earliest = task.at
        }
        this.advance(Math.max(0, earliest - current))
      }
    },
    pendingCount: () => queue.size,
  }
}
