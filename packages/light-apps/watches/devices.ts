import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../../contracts/server.ts'
import { createRegistry, requireOnlineDevice } from '../../devices/registry.ts'
import type { Selection, WatchDevice } from './contract.ts'

export type Grant = Selection & { local: boolean }

export function watchDevices(db: DatabaseSync) {
  const registry = createRegistry(db)
  db.exec(`CREATE TABLE IF NOT EXISTS light_watch_devices (
    deviceId TEXT PRIMARY KEY REFERENCES device_registrations(id) ON DELETE CASCADE,
    localGrant TEXT NOT NULL, remoteGrant TEXT
  );
  CREATE TRIGGER IF NOT EXISTS light_watch_restrict AFTER UPDATE OF localOnly ON device_registrations
    WHEN NEW.localOnly=1 AND OLD.localOnly=0 BEGIN
      UPDATE light_watch_devices SET remoteGrant=NULL WHERE deviceId=NEW.id;
    END;
  CREATE TRIGGER IF NOT EXISTS light_watch_disable AFTER UPDATE OF presence ON device_registrations
    WHEN NEW.presence='disabled' BEGIN
      DELETE FROM light_watch_devices WHERE deviceId=NEW.id;
    END;`)

  function requireClient(owner: string, session: string, deviceId: string) {
    registry.checkSession(owner, session, deviceId)
    requireOnlineDevice(db, owner, deviceId, session)
  }

  function advertise(owner: string, session: string, deviceId: string) {
    requireClient(owner, session, deviceId)
    const row = db.prepare(`SELECT d.localOnly, w.localGrant, w.remoteGrant FROM device_registrations d
      LEFT JOIN light_watch_devices w ON w.deviceId=d.id WHERE d.id=?`).get(deviceId)!
    if (row.localGrant && (row.localOnly || row.remoteGrant)) return
    db.prepare(`INSERT INTO light_watch_devices VALUES (?,?,?)
      ON CONFLICT(deviceId) DO UPDATE SET remoteGrant=excluded.remoteGrant`)
      .run(deviceId, randomUUID(), row.localOnly ? null : randomUUID())
  }

  function list(owner: string, session: string) {
    const devices: WatchDevice[] = []
    const select = db.prepare(`SELECT d.sessionId=? AS local, w.localGrant, w.remoteGrant
      FROM device_registrations d JOIN light_watch_devices w ON w.deviceId=d.id
      WHERE d.id=? AND d.presence<>'disabled'`)
    for (const { id, name, platform, online } of registry.list(owner, session)) {
      const row = select.get(session, id)
      if (!row) continue
      const grant = row.local ? row.localGrant : row.remoteGrant
      if (typeof grant === 'string') devices.push({ id, name, platform, online, local: !!row.local, grant })
    }
    return devices
  }

  function bind(owner: string, session: string, selection: Selection) {
    const device = list(owner, session).find(row => row.id === selection.deviceId && row.grant === selection.grant)
    if (!device) throw new UserError('设备授权已变更，请刷新后重新选择', 403)
    const { id, name, platform, local } = device
    return { device: { id, name, platform }, binding: { ...selection, local } }
  }

  function valid(owner: string, binding?: Grant, session?: string) {
    if (!binding) return false
    return !!db.prepare(`SELECT 1 FROM light_watch_devices w JOIN device_registrations d ON d.id=w.deviceId
      JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
      WHERE d.id=? AND d.userId=? AND s.expiresAt>? AND d.presence<>'disabled'
      AND (d.localOnly=0 OR (?=1 AND (? IS NULL OR d.sessionId=?)))
      AND CASE WHEN ?=1 THEN w.localGrant ELSE w.remoteGrant END=?`)
      .get(binding.deviceId, owner, new Date().toISOString(), Number(binding.local), session ?? null,
        session ?? null, Number(binding.local), binding.grant)
  }

  function disable(owner: string, session: string, deviceId: string) {
    registry.checkSession(owner, session, deviceId)
    db.prepare('DELETE FROM light_watch_devices WHERE deviceId=?').run(deviceId)
  }

  return { advertise, list, bind, valid, requireClient, disable }
}
