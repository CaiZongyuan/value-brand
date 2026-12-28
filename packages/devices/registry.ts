import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DeviceInfo, DeviceRegistration } from '../contracts/device.ts'
import { UserError } from '../contracts/server.ts'

const onlineWindow = 36_000

type Presence = 'foreground' | 'offline' | 'disabled'
type Registration = Omit<DeviceInfo, 'tools' | 'online'> & { tools: string; presence: Presence }

// Better Auth stores expiresAt in UTC ISO format. A revoked or expired login also invalidates its device.
const select = `SELECT d.* FROM device_registrations d JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
  WHERE d.userId=? AND s.expiresAt>?`

function info(row: Registration): DeviceInfo {
  const { id, name, platform, lastSeen } = row
  const online = row.presence === 'foreground' && lastSeen + onlineWindow > Date.now()
  return { id, name, platform, lastSeen, tools: JSON.parse(row.tools), online }
}

export function registeredDevice(db: DatabaseSync, userId: string, deviceId: string) {
  const row = db.prepare(select + ' AND d.id=?').get(userId, new Date().toISOString(), deviceId)
  if (!row) throw new UserError('目标设备未登录或已失效，请重新选择设备', 403)
  if (row.presence === 'disabled') throw new UserError('目标设备已停用，请重新选择设备', 409)
  return info(row as Registration)
}

export function requireOnlineDevice(db: DatabaseSync, userId: string, deviceId: string) {
  if (!registeredDevice(db, userId, deviceId).online) throw new UserError('目标设备已离线，请重新选择设备', 409)
}

export function createRegistry(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS device_registrations (
    id TEXT PRIMARY KEY, userId TEXT NOT NULL,
    sessionId TEXT UNIQUE NOT NULL REFERENCES auth_session(id) ON DELETE CASCADE,
    name TEXT NOT NULL, platform TEXT NOT NULL, tools TEXT NOT NULL,
    lastSeen INTEGER NOT NULL, presence TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS device_owner ON device_registrations(userId);`)

  function register(userId: string, sessionId: string, registration: DeviceRegistration) {
    const { name, platform, tools } = registration
    const row = db.prepare(`INSERT INTO device_registrations (id,userId,sessionId,name,platform,tools,lastSeen,presence)
      SELECT ?,userId,id,?,?,?,?,'foreground' FROM auth_session WHERE userId=? AND id=? AND expiresAt>?
      ON CONFLICT(sessionId) DO UPDATE SET name=excluded.name,platform=excluded.platform,
        tools=excluded.tools,lastSeen=excluded.lastSeen,presence=excluded.presence
      RETURNING *`).get(randomUUID(), name, platform, JSON.stringify(tools), Date.now(), userId, sessionId, new Date().toISOString())
    if (!row) throw new UserError('请重新登录', 401)
    return info(row as Registration)
  }

  function list(userId: string) {
    const rows = db.prepare(select + ' ORDER BY d.lastSeen DESC').all(userId, new Date().toISOString())
    return (rows as Registration[]).map(info)
  }

  function checkSession(userId: string, sessionId: string, deviceId: string) {
    const row = db.prepare(select + ' AND d.sessionId=? AND d.id=?')
      .get(userId, new Date().toISOString(), sessionId, deviceId)
    if (!row) throw new UserError('只能操作当前登录的设备', 403)
  }

  function heartbeat(deviceId: string, presence: Presence = 'foreground') {
    const result = db.prepare(`UPDATE device_registrations SET presence=?,lastSeen=? WHERE id=? AND presence<>'disabled'`)
      .run(presence, Date.now(), deviceId)
    if (!result.changes && presence === 'foreground') throw new UserError('请重新启用当前设备', 403)
  }

  return { register, list, checkSession, heartbeat }
}
