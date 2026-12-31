import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { UserError, type App } from '../contracts/server.ts'

const registration = z.strictObject({
  platform: z.enum(['android', 'ios']),
  token: z.string().regex(/^[a-zA-Z0-9_:-]{32,4096}$/),
  generation: z.uuid(),
  locale: z.enum(['zh-CN', 'en']),
})

export type PushTarget = z.infer<typeof registration>
export type Wakeup = PushTarget & { roomId: string; seq: number }
export type PushDelivery = (wakeup: Wakeup, signal: AbortSignal) => Promise<'sent' | 'expired' | 'retry'>
export type PushChannels = Partial<Record<PushTarget['platform'], PushDelivery>>

type Item = Wakeup & { sessionId: string; registrationId: string; attempts: number; allowed: number }

export function mountMobilePush(app: App, db: DatabaseSync, channels: PushChannels) {
  if (!Object.keys(channels).length) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_push_targets (
      sessionId TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
      registrationId TEXT NOT NULL UNIQUE, platform TEXT NOT NULL, token TEXT NOT NULL,
      generation TEXT NOT NULL, locale TEXT NOT NULL, UNIQUE(platform,token)
    );
    CREATE TABLE IF NOT EXISTS mobile_push_pending (
      registrationId TEXT NOT NULL REFERENCES mobile_push_targets(registrationId) ON DELETE CASCADE,
      roomId TEXT NOT NULL, seq INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(registrationId,roomId)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS mobile_push_due ON mobile_push_pending(due);
  `)
  // Temporary triggers belong to this configured connection. The queued records survive a restart.
  for (const [name, event] of [['insert', 'INSERT'], ['finish', 'UPDATE OF status']]) {
    db.exec(`CREATE TEMP TRIGGER mobile_push_${name} AFTER ${event} ON chat_messages
      WHEN NEW.status='sent' BEGIN
        INSERT INTO mobile_push_pending(registrationId,roomId,seq,due,expires)
          SELECT t.registrationId,NEW.conversationId,NEW.seq,unixepoch()*1000+3000,unixepoch()*1000+600000
          FROM chat_members m JOIN auth_session s ON s.userId=m.participantId
          JOIN mobile_push_targets t ON t.sessionId=s.id JOIN chat_rooms r ON r.id=m.roomId
          WHERE m.roomId=NEW.conversationId AND m.kind='human' AND m.endSeq IS NULL
            AND m.participantId<>NEW.senderId AND r.kind<>'ops' AND r.closed=0
            AND NEW.seq>=m.startSeq AND NEW.seq>m.readSeq
        ON CONFLICT(registrationId,roomId) DO UPDATE SET seq=excluded.seq,attempts=0,
          due=min(mobile_push_pending.due,excluded.due),expires=excluded.expires
          WHERE excluded.seq>mobile_push_pending.seq;
      END`)
  }

  const register = db.prepare(`INSERT INTO mobile_push_targets(sessionId,registrationId,platform,token,generation,locale)
    VALUES(?,?,?,?,?,?) ON CONFLICT(sessionId) DO UPDATE SET
      platform=excluded.platform,token=excluded.token,generation=excluded.generation,locale=excluded.locale`)
  const remove = db.prepare('DELETE FROM mobile_push_targets WHERE sessionId=?')
  const retire = db.prepare('DELETE FROM mobile_push_targets WHERE registrationId=? AND token=? AND generation=?')
  const replace = db.prepare(`DELETE FROM mobile_push_targets WHERE
    (platform=? AND token=? AND sessionId<>?) OR (sessionId=? AND generation<>?)`)
  app.put('/api/mobile/push', bodyLimit({ maxSize: 8192 }), async c => {
    const input = registration.safeParse(await c.req.json().catch(() => null))
    if (!input.success || !channels[input.data.platform]) throw new UserError('该设备暂时无法登记通知')
    const { platform, token, locale, generation } = input.data
    if (platform === 'ios' && !/^[a-f0-9]{32,512}$/i.test(token)) throw new UserError('设备通知标识无效')
    const session = c.get('authSession')!
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
        .get(session.id, c.get('user').id, new Date().toISOString())) throw new UserError('请重新登录', 401)
      replace.run(platform, token, session.id, session.id, generation)
      register.run(session.id, randomUUID(), platform, token, generation, locale)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return c.body(null, 204)
  })
  app.delete('/api/mobile/push', c => {
    remove.run(c.get('authSession')!.id)
    return c.body(null, 204)
  })

  const pending = db.prepare(`SELECT p.*,t.sessionId,t.platform,t.token,t.locale,t.generation,
    (p.expires>? AND s.expiresAt>? AND EXISTS (
      SELECT 1 FROM chat_members m JOIN chat_rooms r ON r.id=m.roomId
      WHERE m.roomId=p.roomId AND m.participantId=s.userId AND m.endSeq IS NULL
        AND r.closed=0 AND r.kind<>'ops' AND m.startSeq<=p.seq AND m.readSeq<p.seq
    )) AS allowed FROM mobile_push_pending p
    JOIN mobile_push_targets t ON t.registrationId=p.registrationId
    JOIN auth_session s ON s.id=t.sessionId WHERE p.due<=? ORDER BY p.due LIMIT 16`)
  const complete = db.prepare('DELETE FROM mobile_push_pending WHERE registrationId=? AND roomId=? AND seq=?')
  const retry = db.prepare(`UPDATE mobile_push_pending SET attempts=attempts+1,due=?
    WHERE registrationId=? AND roomId=? AND seq=?`)
  const controller = new AbortController()
  async function deliver(item: Item) {
    const { registrationId, platform, roomId, seq, token, generation, locale } = item
    const channel = channels[platform]
    let result: Awaited<ReturnType<PushDelivery>> = 'sent'
    if (item.allowed && channel) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
      try {
        result = await channel({ platform, roomId, seq, token, generation, locale }, signal)
      } catch {
        result = 'retry'
      }
    }
    if (controller.signal.aborted) return
    if (result === 'expired') retire.run(registrationId, token, generation)
    else if (result === 'retry' && item.attempts < 6) {
      retry.run(Date.now() + 2000 * 2 ** item.attempts, registrationId, roomId, seq)
    } else complete.run(registrationId, roomId, seq)
  }

  let timer: NodeJS.Timeout | undefined
  async function flush() {
    if (db.isTransaction || controller.signal.aborted) return
    const now = Date.now()
    const batch = pending.all(now, new Date(now).toISOString(), now) as Item[]
    await Promise.all(batch.map(deliver))
  }
  async function pump() {
    try {
      await flush()
    } catch {
      console.error('手机通知队列暂时无法处理')
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(pump, 2000).unref()
    }
  }
  return {
    flush,
    start() { timer = setTimeout(pump, 0).unref() },
    close() { clearTimeout(timer); controller.abort() },
  }
}
