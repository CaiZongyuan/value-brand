import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import {
  type CommunityDevicesPage, type TicketJob, type TicketReceipt, type ticketLease, ticketScope,
} from '../contracts/community-device.ts'
import { UserError } from '../contracts/server.ts'
import type { Store } from '../messaging/store.ts'
import { createCommunityRegistry, type Registration } from './community-registry.ts'

type Hooks = {
  allowed: (runId: string) => boolean
  terminate: (runId: string, error?: string) => void
  pump: () => void
}
type Job = {
  runId: string; eventId: string; title: string; account: string | null; deadline: number
  attempt: number; remaining: number | null; receivedAt: number | null
}
type Attempt = {
  runId: string; attempt: number; deviceId: string; version: number; lease: string; leaseUntil: number
  receivedAt: number | null; result: string | null; late: number
}

const waiting = `FROM community_device_jobs j JOIN chat_runs r ON r.id=j.runId
  LEFT JOIN community_device_attempts a ON a.runId=j.runId AND a.attempt=j.attempt
  WHERE r.status='queued' AND j.remaining IS NULL`

function ticketQuestion(text: string) {
  const unquoted = text.replace(/^[ \t]*>.*$/gm, '')
  const request = unquoted.replace(/\s+/g, '')
  return /查票|余票|余位|余座|剩(?:余|下)?席位|票还|票够|几张票|票务/.test(request) ||
    /(?:有|剩|查|要)(?:多少|几|[一二两三四五六七八九十\d]+)?(?:张|个)?(?:门票|票|座位|席位|名额)/.test(request) ||
    /\btickets?\b|\bseats? (?:available|left)\b/i.test(unquoted)
}

export function createCommunityQueue(store: Store, hooks: Hooks) {
  const { db, services } = store
  if (!services.community) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='community_devices'").get()) {
      db.exec("UPDATE community_devices SET state='revoked',version=version+1 WHERE state<>'revoked'")
    }
    return
  }
  if (!services.communityModule) return
  const communityId = String(db.prepare('SELECT id FROM instance').get()!.id)
  const registry = createCommunityRegistry(db, communityId)
  db.exec(`CREATE TABLE IF NOT EXISTS community_device_jobs (
    runId TEXT PRIMARY KEY REFERENCES chat_runs, communityId TEXT NOT NULL, eventId TEXT NOT NULL,
    title TEXT NOT NULL, account TEXT, deadline INTEGER NOT NULL, retryAt INTEGER NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0, remaining INTEGER, receivedAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS community_device_attempts (
    runId TEXT NOT NULL REFERENCES community_device_jobs, attempt INTEGER NOT NULL,
    deviceId TEXT NOT NULL REFERENCES community_devices, version INTEGER NOT NULL,
    lease TEXT NOT NULL UNIQUE, leaseUntil INTEGER NOT NULL, receivedAt INTEGER, result TEXT, late INTEGER,
    PRIMARY KEY(runId,attempt)
  );
  CREATE INDEX IF NOT EXISTS community_attempts_by_device ON community_device_attempts(deviceId,leaseUntil);
  CREATE INDEX IF NOT EXISTS community_attempts_by_time ON community_device_attempts(receivedAt);
  CREATE INDEX IF NOT EXISTS community_waiting ON community_device_jobs(deadline) WHERE remaining IS NULL;`)

  let timer: NodeJS.Timeout | undefined
  function close() {
    clearTimeout(timer)
  }

  function schedule() {
    clearTimeout(timer)
    const next = db.prepare('SELECT min(j.deadline) AS deadline ' + waiting).get()?.deadline
    if (typeof next === 'number') timer = setTimeout(hooks.pump, Math.max(1, next - Date.now())).unref()
  }

  function expire() {
    const rows = db.prepare('SELECT j.runId ' + waiting + ' AND (j.deadline<=? OR j.communityId<>?)')
      .all(Date.now(), communityId)
    for (const row of rows) hooks.terminate(String(row.runId), '等待社群设备超时，请重新查票。')
    schedule()
  }

  function lookup(runId: string) {
    return db.prepare('SELECT * FROM community_device_jobs WHERE runId=?').get(runId) as Job | undefined
  }

  function start(runId: string, text: string, createdAt: number) {
    if (!ticketQuestion(text)) return false
    const events = registry.events()
    const day = /(?:周|星期)([日天一二三四五六])/.exec(text)?.[1]
    const candidates = events.filter(item => {
      if (!day) return true
      const weekday = new Date(item.start + 8 * 3600_000).getUTCDay()
      return '日一二三四五六'[weekday] === day.replace('天', '日')
    })
    const event = candidates.find(item => text.includes(item.title)) ?? candidates.find(item =>
      item.title.split('·').some(part => part.trim().length >= 2 && text.includes(part.trim()))) ?? candidates[0]
    if (!event) return false
    const deadline = Math.min(event.start, createdAt + 15 * 60_000)
    if (deadline <= Date.now()) {
      hooks.terminate(runId, '查票请求已过期，请重新发送。')
      return true
    }
    db.prepare(`INSERT INTO community_device_jobs(runId,communityId,eventId,title,deadline,retryAt)
      VALUES (?,?,?,?,?,?)`).run(runId, communityId, event.id, event.title, deadline, Date.now())
    db.prepare(`INSERT INTO chat_tool_steps(runId,taskId,name,status) VALUES (?,-1,?,'running')`)
      .run(runId, ticketScope.tool)
    schedule()
    return true
  }

  function currentGrant(runId: string) {
    return !!db.prepare(`SELECT 1 FROM community_device_jobs j JOIN community_device_attempts a
      ON a.runId=j.runId AND a.attempt=j.attempt JOIN community_devices d ON a.deviceId=d.deviceId
      JOIN community_events e ON j.eventId=e.id WHERE j.runId=? AND j.communityId=? AND j.communityId=d.communityId
      AND j.eventId=d.eventId AND j.account=d.account AND d.version=a.version AND d.state='active' AND d.expiresAt>?
      AND d.agentId=? AND d.tool=? AND d.data=? AND e.start>? AND j.deadline>?`)
      .get(runId, communityId, Date.now(), ticketScope.agentId, ticketScope.tool, ticketScope.data, Date.now(), Date.now())
  }

  function claim(device: Registration): TicketJob | null {
    const now = Date.now()
    const job = db.prepare(`SELECT j.* ` + waiting + ` AND j.communityId=? AND j.eventId=?
      AND (j.account IS NULL OR j.account=?) AND j.retryAt<=? AND j.deadline>? AND r.agentId=?
      AND (a.leaseUntil IS NULL OR a.leaseUntil<=? OR a.deviceId=?)
      ORDER BY (a.deviceId=? AND a.leaseUntil>?) DESC, j.rowid LIMIT 1`)
      .get(communityId, device.eventId, device.account, now, now, device.agentId, now, device.deviceId,
        device.deviceId, now) as Job | undefined
    if (!job) return null
    const { runId, eventId, deadline } = job
    if (!hooks.allowed(runId) || !registry.events().some(event => event.id === eventId)) {
      hooks.terminate(runId)
      queueMicrotask(hooks.pump)
      return null
    }
    let attempt = db.prepare('SELECT * FROM community_device_attempts WHERE runId=? AND attempt=?')
      .get(runId, job.attempt) as Attempt | undefined
    if (!attempt || attempt.leaseUntil <= now || attempt.receivedAt !== null || attempt.version !== device.version) {
      const until = Math.min(now + 30_000, deadline, device.expiresAt)
      attempt = db.prepare(`INSERT INTO community_device_attempts(runId,attempt,deviceId,version,lease,leaseUntil)
        VALUES (?,?,?,?,?,?) RETURNING *`).get(runId, job.attempt + 1, device.deviceId, device.version, randomUUID(), until) as Attempt
      db.prepare('UPDATE community_device_jobs SET attempt=?,account=? WHERE runId=?')
        .run(attempt.attempt, device.account, runId)
    }
    return {
      ...ticketScope, communityId, deviceId: device.deviceId, account: device.account, eventId, runId, deadline,
      attempt: attempt.attempt, lease: attempt.lease, leaseUntil: attempt.leaseUntil,
    }
  }

  function attemptFor(device: Registration, { runId, lease }: z.infer<typeof ticketLease>) {
    const attempt = db.prepare('SELECT * FROM community_device_attempts WHERE runId=? AND lease=? AND deviceId=?')
      .get(runId, lease, device.deviceId) as Attempt | undefined
    if (!attempt) throw new UserError('社群设备租约无效。', 409)
    return attempt
  }

  function valid(attempt: Attempt) {
    const job = lookup(attempt.runId)
    return job && job.remaining === null && job.attempt === attempt.attempt && attempt.leaseUntil > Date.now()
      && currentGrant(job.runId) && hooks.allowed(job.runId)
  }

  function ping(device: Registration, input: z.infer<typeof ticketLease>) {
    const attempt = attemptFor(device, input)
    if (attempt.receivedAt !== null || !valid(attempt)) throw new UserError('社群设备租约已失效。', 409)
    const leaseUntil = Math.min(Date.now() + 30_000, lookup(input.runId)!.deadline, device.expiresAt)
    db.prepare('UPDATE community_device_attempts SET leaseUntil=? WHERE lease=?').run(leaseUntil, input.lease)
    return { leaseUntil }
  }

  function receipt(device: Registration, input: TicketReceipt) {
    const attempt = attemptFor(device, input)
    const { runId, result } = input
    const encoded = JSON.stringify(result)
    if (attempt.receivedAt !== null) {
      if (attempt.result !== encoded) throw new UserError('回执与原结果冲突。', 409)
      return { late: !!attempt.late }
    }
    const late = !valid(attempt)
    const now = Date.now()
    db.prepare(`UPDATE community_device_attempts SET receivedAt=?,result=?,late=?,leaseUntil=? WHERE lease=?`)
      .run(now, encoded, Number(late), now, input.lease)
    if (!late) {
      if ('remaining' in result) {
        db.prepare('UPDATE community_device_jobs SET remaining=?,receivedAt=? WHERE runId=?').run(result.remaining, now, runId)
        db.prepare("UPDATE chat_tool_steps SET status='done' WHERE runId=? AND taskId=-1").run(runId)
      } else if (result.error === 'unavailable' && attempt.attempt < 3) {
        db.prepare('UPDATE community_device_jobs SET retryAt=? WHERE runId=?').run(now + 5_000 * attempt.attempt, runId)
      } else {
        hooks.terminate(runId, '社群设备未能核实余票，请稍后重试。')
      }
    }
    queueMicrotask(hooks.pump)
    return { late }
  }

  function invalidate(deviceId: string) {
    db.prepare('UPDATE community_device_attempts SET leaseUntil=0 WHERE deviceId=? AND receivedAt IS NULL').run(deviceId)
    queueMicrotask(hooks.pump)
  }

  function overview(): CommunityDevicesPage {
    const pending = db.prepare(`SELECT j.runId,j.eventId,j.deadline,CASE WHEN a.leaseUntil>? THEN a.deviceId END AS deviceId `
      + waiting + ' AND j.communityId=? AND j.deadline>? ORDER BY j.rowid')
      .all(Date.now(), communityId, Date.now()) as CommunityDevicesPage['pending']
    const rows = db.prepare(`SELECT a.* FROM community_device_attempts a JOIN community_device_jobs j ON j.runId=a.runId
      WHERE j.communityId=? AND a.receivedAt IS NOT NULL ORDER BY a.receivedAt DESC,a.rowid DESC LIMIT 20`)
      .all(communityId) as Attempt[]
    const receipts = rows.map(({ runId, deviceId, attempt, receivedAt, late, result }) => ({
      runId, deviceId, attempt, receivedAt: receivedAt!, late: !!late, result: JSON.parse(result!),
    }))
    return { devices: registry.list(), events: registry.events(), pending, receipts }
  }

  return { store, registry, claim, ping, receipt, invalidate, overview, close, expire, start, lookup, currentGrant }
}
