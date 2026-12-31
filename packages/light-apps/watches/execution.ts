import { randomUUID } from 'node:crypto'
import { UserError } from '../../contracts/server.ts'
import { checkPublicInput, publicUrl } from '../../files/network.ts'
import { historySize, minute, source, type Lease, type Receipt } from './contract.ts'
import { release, type Stored, type WatchStore } from './store.ts'

export function claim(store: WatchStore, owner: string, session: string, deviceId: string): Lease | null {
  store.devices.advertise(owner, session, deviceId)
  const now = Date.now()
  const rows = store.db.prepare(`SELECT id FROM light_watches WHERE owner=? AND wakeAt IS NOT NULL
    AND json_extract(data,'$.binding.deviceId')=? AND json_extract(data,'$.watch.next')<=?
    ORDER BY json_extract(data,'$.watch.next'), rowid`).all(owner, deviceId, now)
  for (const row of rows) {
    const record = store.get(String(row.id))!
    store.reconcile(record)
    const { watch } = record
    if (watch.state !== 'active' || watch.hit || (record.leaseUntil ?? 0) > now) continue
    release(record)
    const retry = store.reserve(owner, 'check', now)
    if (retry) {
      watch.next = retry
      watch.reason = 'limit'
      store.save(record)
      continue
    }
    record.runId ??= randomUUID()
    record.lease = randomUUID()
    record.leaseUntil = Math.min(now + minute, watch.deadline)
    record.lastAttempt = now
    watch.progress = 'checking'
    watch.reason = null
    store.save(record)
    return { deviceId, id: watch.id, version: watch.version, runId: record.runId, token: record.lease }
  }
  return null
}

function current(store: WatchStore, owner: string, session: string, input: Lease) {
  store.devices.requireClient(owner, session, input.deviceId)
  const record = store.get(input.id)
  if (!record || record.owner !== owner || record.binding?.deviceId !== input.deviceId
    || !store.devices.valid(owner, record.binding)) throw new UserError('查价授权已失效', 403)
  return record
}

function requireLease(store: WatchStore, record: Stored, input: Lease) {
  const { watch } = record
  if (watch.state !== 'active' || watch.version !== input.version || watch.hit || record.runId !== input.runId
    || record.lease !== input.token || !record.leaseUntil || record.leaseUntil <= Date.now() || watch.deadline <= Date.now()) {
    throw new UserError('查价领取已失效', 409)
  }
  if (!store.permission(record)) throw new UserError('查价权限已变更', 403)
}

export function begin(store: WatchStore, owner: string, session: string, input: Lease) {
  const record = current(store, owner, session, input)
  requireLease(store, record, input)
  if (record.startedAt) throw new UserError('已经开始检查', 409)
  const { url, field, currency } = record.watch
  const quote = source.safeParse({ url, field, currency })
  if (!quote.success) throw new UserError('请重新核对报价来源', 403)
  publicUrl(url)
  checkPublicInput(field)
  record.startedAt = Date.now()
  store.save(record, false)
  return { source: quote.data, remainingMs: record.leaseUntil! - record.startedAt }
}

export function finish(store: WatchStore, owner: string, session: string, input: Receipt) {
  const record = current(store, owner, session, input)
  const { watch, receipt, startedAt } = record
  const replayVersion = watch.state === 'matched' ? watch.version - 1 : watch.version
  if (receipt?.token === input.token && input.version === replayVersion && watch.deadline > Date.now()) {
    if (!store.permission(record)) throw new UserError('查价权限已变更', 403)
    if (JSON.stringify(receipt) !== JSON.stringify(input)) throw new UserError('回执与原结果不符', 409)
    return
  }
  requireLease(store, record, input)
  if (!startedAt) throw new UserError('尚未开始检查', 409)
  release(record)
  delete record.runId
  record.receipt = input
  const { result } = input
  watch.history = [{ ...result, at: startedAt, device: watch.device!.name }, ...watch.history].slice(0, historySize)
  watch.checks++
  if ('price' in result && result.price <= watch.target) watch.hit = result.price
  watch.next = watch.hit ? Date.now() : startedAt + watch.intervalMinutes * minute
  store.save(record)
}
