import { randomUUID } from 'node:crypto'
import { quietUntil } from '../../personal/time.ts'
import { historySize, minute, type Result, type Watch } from './contract.ts'
import { checkQuote } from './quote.ts'
import { stop, type Stored, type WatchStore } from './store.ts'

function reminder(watch: Watch) {
  const host = new URL(watch.url).hostname
  const price = watch.currency + ' ' + watch.hit
  return watch.locale === 'en'
    ? host + ' reached ' + price + ' (target ≤ ' + watch.target + '). See Apps → Price watches for the source and check time.'
    : host + ' 已降至 ' + price + '（目标 ≤ ' + watch.target + '）。在「应用 → 后台查价」查看来源和检查时间。'
}

function deliver(store: WatchStore, record: Stored, now: number) {
  const { watch, roomId, owner } = record
  const settings = store.permission(record)
  if (!settings) return stop(record, 'paused', 'permission')
  const until = quietUntil(settings.notifications, now)
  if (until > now) {
    watch.next = until
    return
  }
  try {
    store.services.chat.post(roomId, {
      id: 'agent:' + owner, kind: 'agent', name: settings.profile.assistant, ownerId: owner,
    }, reminder(watch), 'lightWatch:' + watch.id)
    stop(record, 'matched')
  } catch {
    record.sends++
    if (record.sends >= 3) return stop(record, 'paused', 'delivery')
    watch.reason = 'delivery'
    watch.next = now + record.sends * minute
  }
}

export function createWorker(store: WatchStore) {
  let running = false
  let timer: NodeJS.Timeout | undefined
  let inFlight: { id: string; lease: string; controller: AbortController; timeout: NodeJS.Timeout } | undefined

  function schedule(backoff = 0) {
    if (!running || inFlight) return
    clearTimeout(timer)
    const next = store.earliest()
    if (!next) return
    const delay = Math.min(2_147_483_647, Math.max(backoff, next.wakeAt - Date.now()))
    timer = setTimeout(tick, delay)
    timer.unref()
  }

  function claim() {
    const next = store.earliest()
    const now = Date.now()
    if (!next || next.wakeAt > now) return
    const record = store.get(next.id)!
    const { watch } = record
    if (watch.deadline <= now) {
      stop(record, 'expired')
    } else if (watch.hit) {
      deliver(store, record, now)
    } else if (!store.permission(record)) {
      stop(record, 'paused', 'permission')
    } else {
      const retry = store.reserve(record.owner, 'check', now)
      if (retry) {
        const notify = watch.reason !== 'limit'
        watch.next = retry
        watch.reason = 'limit'
        delete record.lease
        delete record.leaseUntil
        store.save(record, notify)
        return
      }
      record.lease = randomUUID()
      record.leaseUntil = now + minute
      record.lastAttempt = now
      watch.reason = null
      store.save(record, false)
      return { watch, lease: record.lease }
    }
    store.save(record)
  }

  function current(id: string, lease: string) {
    if (!running || inFlight?.lease !== lease) return
    const record = store.get(id)
    if (record?.lease === lease && record.watch.state === 'active' && record.leaseUntil! > Date.now()) return record
  }

  function finish(id: string, lease: string, result: Result, revoked: boolean) {
    const record = current(id, lease)
    if (!record) return
    delete record.lease
    delete record.leaseUntil
    const { watch } = record
    const now = Date.now()
    if (now >= watch.deadline) {
      stop(record, 'expired')
    } else if (revoked || !store.permission(record)) {
      stop(record, 'paused', 'permission')
    } else {
      watch.history = [{ at: now, ...result }, ...watch.history].slice(0, historySize)
      watch.checks++
      if ('price' in result && result.price <= watch.target) {
        watch.hit = result.price
        watch.next = now
      } else {
        watch.next = now + watch.intervalMinutes * minute
      }
    }
    store.save(record)
  }

  async function tick() {
    if (!running || inFlight) return
    let backoff = 0
    try {
      const work = store.transaction(claim)
      if (!work) return
      const { watch, lease } = work
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), Math.min(8000, watch.deadline - Date.now()))
      inFlight = { id: watch.id, lease, controller, timeout }
      let revoked = false
      try {
        const result = await checkQuote(store.db, watch, {
          signal: controller.signal,
          check() {
            controller.signal.throwIfAborted()
            const record = current(watch.id, lease)
            if (!record || record.watch.deadline <= Date.now() || !store.permission(record)) {
              revoked = true
              throw new Error('Access changed')
            }
          },
        })
        if (running && inFlight?.lease === lease) store.transaction(() => finish(watch.id, lease, result, revoked))
      } finally {
        clearTimeout(timeout)
        if (inFlight?.lease === lease) inFlight = undefined
      }
    } catch {
      backoff = 5000
    } finally {
      schedule(backoff)
    }
  }

  function interrupt(id: string) {
    if (inFlight?.id !== id) return
    clearTimeout(inFlight.timeout)
    inFlight.controller.abort()
    inFlight = undefined
  }

  function close() {
    running = false
    clearTimeout(timer)
    if (!inFlight) return
    const { id, lease } = inFlight
    interrupt(id)
    store.transaction(() => {
      const record = store.get(id)
      if (record?.lease !== lease) return
      delete record.lease
      delete record.leaseUntil
      record.watch.next = Math.max(Date.now(), record.lastAttempt! + minute)
      store.save(record, false)
    })
  }

  return {
    start() {
      running = true
      schedule()
    },
    changed(watch: Watch) {
      if (watch.state !== 'active') interrupt(watch.id)
      schedule()
    },
    close,
  }
}
