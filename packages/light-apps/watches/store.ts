import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { User } from '../../contracts/index.ts'
import { UserError, type Services } from '../../contracts/server.ts'
import { checkPublicInput, publicUrl } from '../../files/network.ts'
import { Store as PersonalStore } from '../../personal/store.ts'
import { lifetime, minute, publicSource, type Command, type Configuration, type Receipt, type Selection, type Watch } from './contract.ts'
import { watchDevices, type Grant } from './devices.ts'

export type Stored = {
  protocol: 1
  owner: string
  roomId: string
  watch: Watch
  original?: Selection
  binding?: Grant
  lastCommand?: Command
  lastAttempt?: number
  runId?: string
  lease?: string
  leaseUntil?: number
  startedAt?: number
  receipt?: Receipt
  sends: number
}

export function release(record: Stored) {
  delete record.lease
  delete record.leaseUntil
  delete record.startedAt
  delete record.watch.progress
}

export function stop(record: Stored, state: Exclude<Watch['state'], 'active'>, reason: Watch['reason'] = null) {
  release(record)
  delete record.runId
  Object.assign(record.watch, { state, reason, next: null, version: record.watch.version + 1 })
}

function unbind(record: Stored) {
  stop(record, 'paused', 'device')
  delete record.binding
  delete record.watch.device
}

function decode(row?: Record<string, SQLOutputValue>): Stored | undefined {
  return row && JSON.parse(String(row.data))
}

export class WatchStore {
  readonly db: DatabaseSync
  readonly devices: ReturnType<typeof watchDevices>
  private readonly personal: PersonalStore

  constructor(readonly services: Services) {
    this.db = services.db
    this.devices = watchDevices(this.db)
    this.personal = new PersonalStore(services)
    this.db.exec(`CREATE TABLE IF NOT EXISTS light_watches (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
      requestId TEXT NOT NULL, data TEXT NOT NULL, wakeAt INTEGER, retireAt INTEGER,
      UNIQUE(owner, requestId)
    );
    CREATE INDEX IF NOT EXISTS light_watch_wake ON light_watches(wakeAt) WHERE wakeAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS light_watch_retire ON light_watches(retireAt) WHERE retireAt IS NOT NULL;
    CREATE TABLE IF NOT EXISTS light_watch_usage (owner TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS light_watch_usage_time ON light_watch_usage(at);`)
    this.transaction(() => this.migrate())
  }

  private migrate() {
    const rows = this.db.prepare(`SELECT data FROM light_watches WHERE wakeAt IS NOT NULL
      AND json_extract(data,'$.protocol') IS NULL`).all()
    for (const row of rows) {
      const record = decode(row)!
      const { watch, owner, roomId } = record
      record.protocol = 1
      const posted = this.db.prepare(`SELECT createdAt FROM chat_messages
        WHERE conversationId=? AND senderId=? AND clientId=?`).get(roomId, 'agent:' + owner, 'post:lightWatch:' + watch.id)
      if (posted) {
        watch.notifiedAt = Number(posted.createdAt)
        stop(record, 'matched')
      } else if (watch.deadline <= Date.now()) {
        stop(record, 'expired')
      } else {
        // The old worker committed history and released its lease together. An orphan has no committed quote.
        const due = Math.max(watch.next ?? 0, record.leaseUntil ?? 0)
        unbind(record)
        watch.next = due || null
      }
      this.save(record)
    }
  }

  transaction<T>(run: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  requireSession(owner: string, session: string) {
    const current = this.db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
    if (!current.get(session, owner, new Date().toISOString())) throw new UserError('请重新登录', 401)
  }

  permission({ owner, roomId }: Stored) {
    const user = this.db.prepare(`SELECT id, name, email, role FROM auth_user WHERE id=? AND role IN ('user','admin')`)
      .get(owner) as User | undefined
    if (!user || !this.db.prepare("SELECT 1 FROM chat_rooms WHERE id=? AND kind='main' AND uniqueKey=?").get(roomId, 'main:' + owner)
      || !this.personal.privateRoom(owner, { roomId, via: 'settings', at: Date.now() })) return
    const settings = this.personal.settings(user)
    if (settings.notifications.proactive) return settings
  }

  private requirePermission(record: Stored) {
    if (!this.permission(record)) throw new UserError('请检查私人主对话和主动提醒权限', 403)
  }

  list(owner: string) {
    const rows = this.db.prepare('SELECT data FROM light_watches WHERE owner=? AND (retireAt IS NULL OR retireAt>?) ORDER BY retireAt IS NOT NULL, rowid DESC')
      .all(owner, Date.now())
    return rows.map(row => {
      const record = decode(row)!
      this.reconcile(record)
      return record.watch
    })
  }

  reconcile(record: Stored) {
    const { watch, owner, binding } = record
    if (watch.state !== 'active' && watch.state !== 'paused') return
    if (watch.deadline <= Date.now()) stop(record, 'expired')
    else if (binding && !this.devices.valid(owner, binding)) unbind(record)
    else if (watch.state === 'active' && !this.permission(record)) stop(record, 'paused', 'permission')
    else return
    this.save(record)
  }

  get(id: string) {
    return decode(this.db.prepare('SELECT data FROM light_watches WHERE id=?').get(id))
  }

  earliest() {
    return this.db.prepare('SELECT id, wakeAt FROM light_watches WHERE wakeAt IS NOT NULL ORDER BY wakeAt LIMIT 1')
      .get() as { id: string; wakeAt: number } | undefined
  }

  save(record: Stored, notify = true) {
    const { watch, owner, leaseUntil } = record
    const ended = watch.state !== 'active' && watch.state !== 'paused'
    const due = watch.state === 'active' && watch.progress !== 'waiting' ? leaseUntil ?? watch.next : null
    const wakeAt = ended ? null : Math.min(watch.deadline, due ?? watch.deadline)
    // Retain the receipt past the original deadline so a late retry can never recreate the same watch.
    const retireAt = ended ? Math.max(watch.deadline, Date.now() + 7 * 1440 * minute) : null
    this.db.prepare('UPDATE light_watches SET data=?, wakeAt=?, retireAt=? WHERE id=?')
      .run(JSON.stringify(record), wakeAt, retireAt, watch.id)
    if (notify) this.services.notify(owner, 'lightWatch', watch.id)
  }

  reserve(owner: string, kind: 'check' | 'command', now: number) {
    this.db.prepare('DELETE FROM light_watch_usage WHERE at<=?').run(now - minute)
    const usage = this.db.prepare(`SELECT count(*) AS total, min(at) AS oldest,
      count(*) FILTER (WHERE owner=?) AS personal, min(at) FILTER (WHERE owner=?) AS first
      FROM light_watch_usage WHERE kind=?`).get(owner, owner, kind)!
    const [perUser, perServer] = kind === 'check' ? [4, 30] : [12, 120]
    const retryAt = Math.max(Number(usage.total) >= perServer ? Number(usage.oldest) + minute : 0,
      Number(usage.personal) >= perUser ? Number(usage.first) + minute : 0)
    if (retryAt) return retryAt
    this.db.prepare('INSERT INTO light_watch_usage VALUES (?,?,?)').run(owner, kind, now)
    return 0
  }

  private charge(owner: string, now: number) {
    if (this.reserve(owner, 'command', now)) throw new UserError('操作频繁，请稍后再试', 429)
  }

  create(user: User, session: string, requestId: string, config: Configuration, selection: Selection) {
    const owner = user.id
    const prior = decode(this.db.prepare('SELECT data FROM light_watches WHERE owner=? AND requestId=?').get(owner, requestId))
    if (prior) {
      if (prior.original?.deviceId !== selection.deviceId || prior.original.grant !== selection.grant
        || Object.entries(config).some(([key, value]) => prior.watch[key as keyof Configuration] !== value)) {
        throw new UserError('请求编号已用于其他条件', 409)
      }
      return prior.watch
    }
    const now = Date.now()
    if (config.deadline <= now || config.deadline > now + lifetime) throw new UserError('请选择未来 30 天内的截止时间')
    checkPublicInput(config.url)
    publicUrl(config.url)
    checkPublicInput(config.field)
    const { device, binding } = this.devices.bind(owner, session, selection)
    this.charge(owner, now)
    this.db.prepare('DELETE FROM light_watches WHERE owner=? AND retireAt<=?').run(owner, now)
    this.db.prepare(`DELETE FROM light_watches WHERE id IN
      (SELECT id FROM light_watches WHERE retireAt<=? ORDER BY retireAt LIMIT 128)`).run(now)
    const usage = this.db.prepare('SELECT count(*) AS total, count(wakeAt) AS active FROM light_watches WHERE owner=?').get(owner)!
    if (Number(usage.active) >= 8 || Number(usage.total) >= 32) throw new UserError('查价任务或历史已达账号上限', 413)
    if (Number(this.db.prepare('SELECT count(*) AS total FROM light_watches').get()!.total) >= 8192
      || Number(this.db.prepare('SELECT count(*) AS active FROM light_watches WHERE wakeAt IS NOT NULL').get()!.active) >= 1000) {
      throw new UserError('实例查价额度不足', 413)
    }
    const id = randomUUID()
    const watch: Watch = {
      ...config, id, device, state: 'active', version: 1, next: now, hit: null, reason: null, history: [], checks: 0,
    }
    const record: Stored = { protocol: 1, owner, roomId: this.services.chat.main(user), watch, sends: 0, original: selection, binding }
    this.requirePermission(record)
    this.db.prepare('INSERT INTO light_watches(id,owner,requestId,data,wakeAt) VALUES (?,?,?,?,?)')
      .run(id, owner, requestId, JSON.stringify(record), now)
    this.services.notify(owner, 'lightWatch', id)
    return watch
  }

  change(owner: string, session: string, id: string, input: Command) {
    const record = this.get(id)
    if (!record || record.owner !== owner) throw new UserError('查价任务不存在', 404)
    const { watch, lastCommand } = record
    const { version, action, requestId } = input
    if (lastCommand?.requestId === requestId) {
      if (JSON.stringify(lastCommand) !== JSON.stringify(input)) throw new UserError('请求编号已使用', 409)
      return watch
    }
    const now = Date.now()
    if (watch.version !== version || watch.deadline <= now || !['active', 'paused'].includes(watch.state)) {
      throw new UserError('任务已结束或变更，请刷新', 409)
    }
    if (action === 'cancel') {
      stop(record, 'cancelled')
    } else if (action === 'revoke' && record.binding) {
      unbind(record)
    } else if (action === 'pause' && watch.state === 'active') {
      stop(record, 'paused')
    } else {
      const bind = action === 'bind' && !record.binding && watch.state === 'paused'
      const resume = action === 'resume' && watch.state === 'paused'
      const check = action === 'check' && watch.state === 'active' && !watch.hit && !record.lease
      if (!bind && !resume && !check) throw new UserError('当前状态无法执行，请刷新', 409)
      if (bind) {
        if (!watch.hit && !publicSource(watch.url)) throw new UserError('请使用公开 HTTPS 域名重新创建计划', 403)
        const { device, binding } = this.devices.bind(owner, session, input.device)
        watch.device = device
        record.binding = binding
      }
      if (!this.devices.valid(owner, record.binding, session)) throw new UserError('请重新选择执行设备', 403)
      this.requirePermission(record)
      this.charge(owner, now)
      const availableAt = (record.lastAttempt ?? 0) + minute
      if (check && availableAt > now) throw new UserError('每项任务每分钟只能检查一次', 429)
      watch.next = watch.hit ? now : Math.max(now, availableAt, bind ? watch.next ?? 0 : 0)
      delete watch.progress
      delete record.runId
      watch.state = 'active'
      watch.reason = null
      watch.version++
      record.sends = 0
    }
    record.lastCommand = input
    this.save(record)
    return watch
  }
}
