import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Message, User } from '../contracts/index.ts'
import { UserError, type Services } from '../contracts/server.ts'
import type { Card, Entry, Execution, Memory, Plan, Ref, Settings, Skill, Source } from './types.ts'

export const platformAssistant = { assistant: 'Vivian', tone: '温和、简洁', instructions: '' }
export type AssistantField = keyof typeof platformAssistant
export const assistantFields = Object.keys(platformAssistant) as AssistantField[]

declare module '../contracts/server.ts' {
  interface Community {
    assistantDefaults?(user: User): typeof platformAssistant | undefined
  }
}

type StoredSettings = Settings & { customized?: AssistantField[] }
type Rows = { memory: Memory; skill: Skill; plan: Plan; card: Card; run: Execution; settings: StoredSettings }
type Kind = keyof Rows

function customized(settings?: StoredSettings): AssistantField[] {
  if (!settings) return []
  // Older clients stored a complete platform profile even for a notification-only edit.
  return settings.customized ?? assistantFields.filter(key => settings.profile[key] && settings.profile[key] !== platformAssistant[key])
}

export function personalizedFields(db: DatabaseSync, owner: string) {
  const row = db.prepare("SELECT data FROM personal_entries WHERE owner=? AND kind='settings' AND id=?").get(owner, owner)
  return customized(row && JSON.parse(String(row.data)))
}

export type ItemKind = Exclude<Kind, 'settings' | 'run'>
export const newEntry = (source: Source): Entry => ({ id: randomUUID(), version: 1, updated: Date.now(), source })
export const revision = <T extends Entry>(entry: T): T => ({ ...entry, version: entry.version + 1, updated: Date.now() })
export const conflict = (message = '这条记录已更新，请刷新后再试') => new UserError(message, 409)
export const reference = ({ id, version }: Ref): Ref => ({ id, version })

export class Store {
  constructor(readonly services: Services) {
    services.db.exec(`
      CREATE TABLE IF NOT EXISTS personal_entries (
        owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(owner, kind, id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS personal_slot ON personal_entries(
        owner, json_extract(data,'$.planId'), json_extract(data,'$.scheduled')
      ) WHERE kind='run' AND json_extract(data,'$.manual')=0;
      CREATE INDEX IF NOT EXISTS personal_due ON personal_entries(kind, json_extract(data,'$.next'));
      CREATE INDEX IF NOT EXISTS personal_retry ON personal_entries(kind, json_extract(data,'$.retryAt'));
      CREATE TABLE IF NOT EXISTS personal_requests (
        owner TEXT NOT NULL, request TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL,
        PRIMARY KEY(owner, request)
      );
    `)
  }

  transaction<T>(work: () => T): T {
    const { db } = this.services
    db.exec('SAVEPOINT personal_work')
    try {
      const result = work()
      db.exec('RELEASE personal_work')
      return result
    } catch (error) {
      db.exec('ROLLBACK TO personal_work; RELEASE personal_work')
      throw error
    }
  }

  once(owner: string, request: string, payload: unknown, work: () => Ref | null) {
    return this.transaction(() => {
      const { db } = this.services
      const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
      const prior = db.prepare('SELECT * FROM personal_requests WHERE owner=? AND request=?').get(owner, request)
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw conflict('请求编号已使用，请重新提交')
        return JSON.parse(String(prior.outcome)) as Ref | null
      }
      const ref = work()
      const outcome = ref && reference(ref)
      db.prepare('INSERT INTO personal_requests VALUES (?,?,?,?)').run(owner, request, fingerprint, JSON.stringify(outcome))
      return outcome
    })
  }

  account(id: string) {
    const user = this.services.users().find(item => item.id === id)
    if (!user || (user.role !== 'user' && user.role !== 'admin')) throw new UserError('账号授权已失效', 403)
    return user
  }

  availableHistory(owner: string, history: Message[]) {
    if (!history.length) return history
    const messages = history.flatMap(m => m.replyTo ? [m.id, m.replyTo] : [m.id])
    const rows = this.services.db.prepare(`SELECT value FROM json_each(?)
      JOIN personal_requests ON owner=? AND request='withdraw:' || value`).all(JSON.stringify(messages), owner)
    if (!rows.length) return history
    const withdrawn = new Set(rows.map(row => String(row.value)))
    return history.filter(m => !withdrawn.has(m.id) && !(m.replyTo && withdrawn.has(m.replyTo)))
  }

  private defaults(user: User) {
    if (this.services.community) return this.services.communityModule?.assistantDefaults?.(user) ?? platformAssistant
    return platformAssistant
  }

  settings(user: User): Settings {
    const saved = this.get(user.id, 'settings', user.id)
    const defaults = this.defaults(user)
    // Preserve the profile's field order in the prompt used to resume Pi submissions.
    const profile = {
      assistant: defaults.assistant, nickname: saved?.profile.nickname ?? user.name, tone: defaults.tone,
      instructions: defaults.instructions, autoMemory: saved?.profile.autoMemory ?? true,
    }
    if (saved) {
      for (const key of customized(saved)) profile[key] = saved.profile[key]
    }
    // Reject a stale full-profile form if its inherited values changed while it was open.
    const revision = assistantFields.some(key => defaults[key] !== platformAssistant[key])
      ? createHash('sha256').update(JSON.stringify(defaults)).digest().readUIntBE(0, 6) : 0
    return {
      profile, version: (saved?.version ?? 0) + revision,
      notifications: saved?.notifications ?? { proactive: true, quiet: false, from: '22:00', until: '08:00', zone: 'Asia/Shanghai' },
    }
  }

  private saveSettings(owner: string, value: Settings): StoredSettings {
    const saved = this.get(owner, 'settings', owner)
    const defaults = this.defaults(this.account(owner))
    const prior = customized(saved)
    const fields = assistantFields.filter(key => {
      const next = value.profile[key]
      if (prior.includes(key) && next === saved?.profile[key]) return true
      return next && next !== defaults[key]
    })
    const profile = { ...value.profile, ...platformAssistant }
    for (const key of fields) profile[key] = value.profile[key]
    return { profile, notifications: value.notifications, version: (saved?.version ?? 0) + 1, customized: fields }
  }

  get<K extends Kind>(owner: string, kind: K, id: string): Rows[K] | undefined {
    const row = this.services.db.prepare('SELECT data FROM personal_entries WHERE owner=? AND kind=? AND id=?')
      .get(owner, kind, id)
    if (row) return JSON.parse(String(row.data))
  }

  require<K extends ItemKind>(owner: string, kind: K, id: string, version?: number): Rows[K] {
    const entry = this.get(owner, kind, id)
    if (!entry) throw new UserError('找不到此记录', 404)
    if (version !== undefined && entry.version !== version) throw conflict()
    return entry
  }

  list<K extends Kind>(owner: string, kind: K): Rows[K][] {
    return this.services.db.prepare(`SELECT data FROM personal_entries WHERE owner=? AND kind=?
      ORDER BY coalesce(json_extract(data,'$.updated'),json_extract(data,'$.scheduled')) DESC, rowid DESC`)
      .all(owner, kind).map(row => JSON.parse(String(row.data)))
  }

  scan<K extends Kind>(kind: K, where: string, ...args: (string | number)[]) {
    return this.services.db.prepare(`SELECT owner,data FROM personal_entries WHERE kind=? AND (${where})`)
      .all(kind, ...args).map(row => ({ owner: String(row.owner), item: JSON.parse(String(row.data)) as Rows[K] }))
  }

  put<K extends Kind>(owner: string, kind: K, value: Rows[K]) {
    const id = 'id' in value ? value.id : owner
    this.services.db.prepare(`INSERT INTO personal_entries VALUES (?,?,?,?)
      ON CONFLICT(owner,kind,id) DO UPDATE SET data=excluded.data`)
      .run(owner, kind, id, JSON.stringify('profile' in value ? this.saveSettings(owner, value) : value))
    this.services.notify(owner, 'personal', id)
  }

  remove(owner: string, kind: Kind, id: string) {
    this.services.db.prepare('DELETE FROM personal_entries WHERE owner=? AND kind=? AND id=?').run(owner, kind, id)
    this.services.notify(owner, 'personal', id)
  }
}
