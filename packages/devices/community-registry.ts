import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import {
  type CommunityDevicesPage, type CommunityGrant, type communityPair, type grantAction, type PairedDevice,
  type Pairing, ticketScope,
} from '../contracts/community-device.ts'
import { UserError } from '../contracts/server.ts'

export type Registration = PairedDevice & {
  state: 'pairing' | 'active' | 'paused' | 'revoked'
  version: number
  lastSeen: number | null
  pairUntil: number
  tokenHash: string | null
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function scope(device: Registration): PairedDevice {
  const { deviceId, communityId, agentId, tool, data, eventId, account, name, expiresAt } = device
  return { deviceId, communityId, agentId, tool, data, eventId, account, name, expiresAt }
}

export function createCommunityRegistry(db: DatabaseSync, communityId: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS community_devices (
    deviceId TEXT PRIMARY KEY, communityId TEXT NOT NULL, name TEXT NOT NULL, adminId TEXT NOT NULL,
    agentId TEXT NOT NULL, tool TEXT NOT NULL, data TEXT NOT NULL, eventId TEXT NOT NULL, account TEXT NOT NULL,
    pairHash TEXT NOT NULL UNIQUE, pairUntil INTEGER NOT NULL, tokenHash TEXT UNIQUE,
    state TEXT NOT NULL DEFAULT 'pairing', version INTEGER NOT NULL DEFAULT 1, lastSeen INTEGER, expiresAt INTEGER NOT NULL
  )`)

  function events() {
    return db.prepare('SELECT id,title,start FROM community_events WHERE start>? ORDER BY start,id')
      .all(Date.now()) as CommunityDevicesPage['events']
  }

  function register(adminId: string, grant: CommunityGrant): Pairing {
    const event = events().find(item => item.id === grant.eventId)
    if (!event) throw new UserError('请选择开放预约的活动。', 409)
    const conflict = db.prepare(`SELECT 1 FROM community_devices WHERE communityId=? AND eventId=? AND account<>?
      AND (state IN ('active','paused') OR (state='pairing' AND pairUntil>?)) AND expiresAt>?`)
      .get(communityId, grant.eventId, grant.account, Date.now(), Date.now())
    if (conflict) throw new UserError('该活动已绑定其他票务账号，请先撤销原授权。', 409)
    const deviceId = randomUUID()
    const code = randomBytes(24).toString('base64url')
    const pairUntil = Math.min(Date.now() + 600_000, event.start)
    db.prepare(`INSERT INTO community_devices
      (deviceId,communityId,name,adminId,agentId,tool,data,eventId,account,pairHash,pairUntil,expiresAt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(deviceId, communityId, grant.name, adminId, grant.agentId, grant.tool,
        grant.data, grant.eventId, grant.account, hash(code), pairUntil, event.start)
    return { deviceId, code, pairUntil }
  }

  function pair({ code, token, account }: z.infer<typeof communityPair>) {
    const row = db.prepare(`SELECT * FROM community_devices WHERE communityId=? AND pairHash=?
      AND pairUntil>? AND expiresAt>?`).get(communityId, hash(code), Date.now(), Date.now()) as Registration | undefined
    if (!row || row.account !== account) throw new UserError('配对码或票务账号无效。', 403)
    const tokenHash = hash(token)
    // Only the client that persisted this credential can recover a lost pairing response.
    if (row.state === 'active' && row.tokenHash === tokenHash) return scope(row)
    const saved = db.prepare(`UPDATE OR IGNORE community_devices SET state='active',tokenHash=?,version=version+1
      WHERE deviceId=? AND state='pairing'`).run(tokenHash, row.deviceId)
    if (!saved.changes) throw new UserError('配对码已使用或授权已撤销。', 409)
    return scope(row)
  }

  function change(deviceId: string, { action, version }: z.infer<typeof grantAction>) {
    const state = { pause: 'paused', resume: 'active', revoke: 'revoked' }[action]
    const saved = db.prepare(`UPDATE community_devices SET state=?,version=version+1,lastSeen=NULL
      WHERE communityId=? AND deviceId=? AND version=? AND state<>'revoked' AND
      (?='revoke' OR (state=? AND expiresAt>?))`)
      .run(state, communityId, deviceId, version, action, action === 'pause' ? 'active' : 'paused', Date.now())
    if (!saved.changes) throw new UserError('授权已变化，请刷新后再试。', 409)
  }

  function active(device: Registration) {
    return device.communityId === communityId && device.state === 'active' && device.expiresAt > Date.now() &&
      device.agentId === ticketScope.agentId && device.tool === ticketScope.tool && device.data === ticketScope.data
  }

  function authenticate(header: string | undefined, forReceipt = false) {
    const token = /^Bearer (cd_[\w-]{43})$/.exec(header ?? '')?.[1]
    const row = token && db.prepare('SELECT * FROM community_devices WHERE communityId=? AND tokenHash=?')
      .get(communityId, hash(token)) as Registration | undefined
    if (!row) throw new UserError('社群设备凭据无效。', 401)
    if (!forReceipt && !active(row)) {
      if (row.state === 'paused' && row.expiresAt > Date.now()) throw new UserError('社群设备已暂停。', 403)
      throw new UserError('社群设备授权已失效，请重新配对。', 401)
    }
    if (!forReceipt) db.prepare('UPDATE community_devices SET lastSeen=? WHERE deviceId=?').run(Date.now(), row.deviceId)
    return row
  }

  function list(): CommunityDevicesPage['devices'] {
    const rows = db.prepare('SELECT * FROM community_devices WHERE communityId=? ORDER BY rowid DESC')
      .all(communityId) as Registration[]
    return rows.map(row => {
      const { lastSeen, version } = row
      const expired = row.expiresAt <= Date.now() || (row.state === 'pairing' && row.pairUntil <= Date.now())
      return {
        ...scope(row), lastSeen, version, state: expired && row.state !== 'revoked' ? 'expired' : row.state,
        online: active(row) && lastSeen !== null && lastSeen + 36_000 > Date.now(),
      }
    })
  }

  return { events, register, pair, change, authenticate, active, list }
}
