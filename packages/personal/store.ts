import { createHash, hash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { product } from '../../products/config.ts'
import type { Message, User } from '../contracts/index.ts'
import { UserError, type Services } from '../contracts/server.ts'
import type { Card, Entry, Execution, Memory, Plan, Ref, Settings, Skill, Source } from './types.ts'

const legacyProfile = { assistant: 'Vivian', tone: '温和、简洁', instructions: '' }
export const platformAssistant = { ...legacyProfile, assistant: product.assistantName ?? legacyProfile.assistant }
export type AssistantField = keyof typeof platformAssistant
export const assistantFields = Object.keys(platformAssistant) as AssistantField[]

declare module '../contracts/server.ts' {
  interface Community {
    assistantDefaults?(user: User): typeof platformAssistant | undefined
  }
}

type StoredSettings = Settings & { customized?: AssistantField[] }
type MessageTime = Pick<Source, 'at' | 'messageId'>
type Withdrawal = { id: string; length: number; updated: number; messageId?: string }
type Rows = { memory: Memory; skill: Skill; plan: Plan; card: Card; run: Execution; settings: StoredSettings; withdrawal: Withdrawal }
type Kind = keyof Rows

function customized(settings?: StoredSettings): AssistantField[] {
  if (!settings) return []
  // Older clients stored a complete platform profile even for a notification-only edit.
  return settings.customized ?? assistantFields.filter(key => settings.profile[key] && settings.profile[key] !== legacyProfile[key])
}

export function personalizedFields(db: DatabaseSync, owner: string) {
  const row = db.prepare("SELECT data FROM personal_entries WHERE owner=? AND kind='settings' AND id=?").get(owner, owner)
  return customized(row && JSON.parse(String(row.data)))
}

// One indexed read covers both the prompt preview and any memory returned by a tool.
export function memoryRevisionReader(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_entries'").get()) return
  const read = db.prepare("SELECT data FROM personal_entries WHERE owner=? AND kind='memoryRevision' AND id=?")
  return (owner: string) => Number(read.get(owner, owner)?.data ?? 0)
}

export type ItemKind = Exclude<Kind, 'settings' | 'run' | 'withdrawal'>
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

  hasChat() {
    return !!this.services.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_runs'").get()
  }

  privateRoom(owner: string, source: Source) {
    if (!this.hasChat()) return true
    const room = this.services.db.prepare(`SELECT 1 FROM chat_rooms r
      JOIN chat_members u ON u.roomId=r.id AND u.participantId=r.ownerId AND u.kind='human' AND u.endSeq IS NULL
      JOIN chat_members a ON a.roomId=r.id AND a.participantId='agent:' || r.ownerId AND a.kind='agent' AND a.endSeq IS NULL
      WHERE r.id=? AND r.ownerId=? AND r.kind IN ('main','topic') AND r.closed=0
        AND (SELECT count(*) FROM chat_members WHERE roomId=r.id AND endSeq IS NULL)=2
        AND (? IS NULL OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.id=? AND m.conversationId=r.id
          AND m.senderId=r.ownerId AND m.status='sent' AND m.seq>=max(u.startSeq,a.startSeq)))`)
      .get(source.roomId, owner, source.messageId ?? null, source.messageId ?? null)
    return !!room
  }

  reviewThrough() {
    const row = this.services.db.prepare(`SELECT coalesce(
      (SELECT min(rowid)-1 FROM chat_runs WHERE status IN ('queued','running')),
      (SELECT max(rowid) FROM chat_runs),0) AS position`).get()!
    return Number(row.position)
  }

  // Regeneration and delayed review share the original human message. Re-enabling memory
  // for a later run must never opt that source in retroactively.
  memoryPaused(owner: string, messageId: string) {
    return this.hasChat() && !!this.services.db.prepare(`SELECT 1 FROM chat_runs
      WHERE sourceId=? AND agentId=? AND retryOf IS NULL AND json_extract(contextPolicy,'$.memoryEnabled')=0`)
      .get(messageId, 'agent:' + owner)
  }

  unreviewed(after: number, limit: number) {
    return this.services.db.prepare(`SELECT r.rowid AS position,r.requesterId AS owner,m.id,m.conversationId,m.createdAt,m.text
      FROM chat_runs r JOIN chat_rooms room ON room.id=r.roomId AND room.audienceVersion=r.audienceVersion
      JOIN chat_messages m ON m.id=r.sourceId AND m.conversationId=r.roomId AND m.senderId=r.requesterId
      JOIN chat_messages reply ON reply.id=r.replyId AND reply.conversationId=r.roomId AND reply.senderId=r.agentId
      WHERE r.rowid>? AND r.status='sent' AND room.kind IN ('main','topic') AND room.ownerId=r.requesterId AND room.closed=0
        AND r.agentId='agent:' || r.requesterId AND m.status='sent' AND reply.status='sent'
        AND json_extract(m.sender,'$.kind')='human' AND json_extract(m.sender,'$.id')=r.requesterId
        AND NOT EXISTS (SELECT 1 FROM personal_requests WHERE owner=r.requesterId AND request='memory:' || r.sourceId)
      ORDER BY r.rowid LIMIT ?`).all(after, limit) as (Pick<Message, 'id' | 'conversationId' | 'createdAt' | 'text'> & { owner: string; position: number })[]
  }

  // Different topics can receive messages in the same millisecond. Use the original
  // message order in that case, including on retries with a newer run ID.
  later(source: MessageTime, cutoff: MessageTime) {
    if (source.at !== cutoff.at) return source.at > cutoff.at
    if (!source.messageId || !cutoff.messageId || !this.hasChat()) return false
    return !!this.services.db.prepare(`SELECT 1 FROM chat_messages m JOIN chat_messages boundary
      ON m.rowid>boundary.rowid WHERE m.id=? AND boundary.id=?`).get(source.messageId, cutoff.messageId)
  }

  withdraw(owner: string, source: Source, phrase = '', through = source) {
    if (source.messageId) this.once(owner, 'withdraw:' + source.messageId, null, () => null)
    if (!phrase) return
    this.services.db.prepare(`INSERT INTO personal_entries VALUES (?, 'memoryRevision', ?, '1')
      ON CONFLICT(owner,kind,id) DO UPDATE SET data=data+1`).run(owner, owner)
    if (phrase.length >= 2) {
      const id = hash('sha256', phrase)
      const previous = this.get(owner, 'withdrawal', id)
      if (previous && this.later({ at: previous.updated, messageId: previous.messageId }, through)) return
      this.put(owner, 'withdrawal', { id, length: phrase.length, updated: through.at, messageId: through.messageId })
    }
  }

  withdrawn(owner: string, source: Source, phrase: string) {
    if (this.withdrawnPhrases(owner)(phrase, source)) return true
    return !!this.services.db.prepare('SELECT 1 FROM personal_requests WHERE owner=? AND request=?')
      .get(owner, 'withdraw:' + source.messageId)
  }

  private withdrawnPhrases(owner: string) {
    const markers = this.list(owner, 'withdrawal')
    const lengths = new Set(markers.map(m => m.length))
    const through = new Map(markers.map(m => [m.id, { at: m.updated, messageId: m.messageId }]))
    // A short forget request can also match a longer preference or an assistant's recap.
    return (text: string, source: MessageTime) => {
      if (!markers.length || source.at > markers[0].updated) return false
      for (const size of lengths) {
        for (let i = 0; i + size <= text.length; i++) {
          const marker = through.get(hash('sha256', text.slice(i, i + size)))
          if (marker && !this.later(source, marker)) return true
        }
      }
      return false
    }
  }

  availableHistory(owner: string, history: Message[]) {
    if (!history.length) return history
    const messages = history.flatMap(m => m.replyTo ? [m.id, m.replyTo] : [m.id])
    const rows = this.services.db.prepare(`SELECT value FROM json_each(?)
      JOIN personal_requests ON owner=? AND request='withdraw:' || value`).all(JSON.stringify(messages), owner)
    const withdrawn = new Set(rows.map(row => String(row.value)))
    for (const card of this.list(owner, 'card')) {
      if (card.kind === 'memory' && card.state !== 'done' && card.source.messageId) withdrawn.add(card.source.messageId)
    }
    const echoes = this.withdrawnPhrases(owner)
    return history.filter(message => {
      if (withdrawn.has(message.id) || (message.replyTo && withdrawn.has(message.replyTo)) ||
        echoes(message.text, { at: message.createdAt, messageId: message.id })) {
        withdrawn.add(message.id)
        return false
      }
      return true
    })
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
    if (kind !== 'withdrawal') this.services.notify(owner, 'personal', id)
  }

  remove(owner: string, kind: Kind, id: string) {
    this.services.db.prepare('DELETE FROM personal_entries WHERE owner=? AND kind=? AND id=?').run(owner, kind, id)
    this.services.notify(owner, 'personal', id)
  }
}
