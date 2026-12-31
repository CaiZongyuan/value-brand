import { quietUntil } from '../../personal/time.ts'
import { minute, type Watch } from './contract.ts'
import { release, stop, type Stored, type WatchStore } from './store.ts'

function reminder(watch: Watch) {
  const host = new URL(watch.url).hostname
  const price = watch.currency + ' ' + watch.hit
  return watch.locale === 'en'
    ? host + ' reached ' + price + ' (target ≤ ' + watch.target + '). See Apps → Price watches for the source and check time.'
    : host + ' 已降至 ' + price + '（目标 ≤ ' + watch.target + '）。在「应用 → 查价任务」查看来源和检查时间。'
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
    watch.notifiedAt = now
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
  let scheduledAt: number | undefined

  function schedule(backoff = 0) {
    if (!running) return
    const next = store.earliest()
    if (timer && next && scheduledAt === next.wakeAt && !backoff) return
    clearTimeout(timer)
    scheduledAt = next?.wakeAt
    if (!next) return
    const delay = Math.min(2_147_483_647, Math.max(backoff, next.wakeAt - Date.now()))
    timer = setTimeout(tick, delay)
    timer.unref()
  }

  function wake() {
    const next = store.earliest()
    const now = Date.now()
    if (!next || next.wakeAt > now) return
    const record = store.get(next.id)!
    store.reconcile(record)
    const { watch } = record
    if (watch.state !== 'active') return
    if (watch.hit) {
      deliver(store, record, now)
    } else {
      release(record)
      watch.progress = 'waiting'
      watch.reason = null
      store.services.notify(record.owner, 'device', record.binding!.deviceId)
    }
    store.save(record)
  }

  function tick() {
    if (!running) return
    timer = undefined
    try {
      store.transaction(wake)
      schedule()
    } catch {
      schedule(5000)
    }
  }

  return {
    start() {
      running = true
      schedule()
    },
    changed: () => schedule(),
    close() {
      running = false
      clearTimeout(timer)
      timer = undefined
    },
  }
}
