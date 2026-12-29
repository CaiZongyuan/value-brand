import type { DatabaseSync } from 'node:sqlite'
import { UserError, type Base } from '../../packages/contracts/server.ts'
import type { User } from '../../packages/contracts/index.ts'
import type { Activity, Entry, Member, Person } from './model.ts'

export function write<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('SAVEPOINT community_write')
  try {
    const result = operation()
    db.exec('RELEASE community_write')
    return result
  } catch (error) {
    db.exec('ROLLBACK TO community_write; RELEASE community_write')
    throw error
  }
}

export function requireChange(changes: number | bigint) {
  if (!changes) throw new UserError('内容已更新，请重新查看后再提交。', 409)
}

const hour = 3600000
const day = 24 * hour
export const localTime = (time: number) => new Date(time + 8 * hour).toISOString().slice(0, 16)
export const monthStart = (month: string) => Date.parse(`${month}-01T00:00:00+08:00`)
export const previousMonth = () => localTime(monthStart(localTime(Date.now()).slice(0, 7)) - 1).slice(0, 7)

export function initialize(db: DatabaseSync) {
  write(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS community_members (
        userId TEXT PRIMARY KEY, groupName TEXT NOT NULL, advisorId TEXT, version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS community_assistants (
        scope TEXT NOT NULL, target TEXT NOT NULL, assistant TEXT NOT NULL, tone TEXT NOT NULL,
        instructions TEXT NOT NULL, groups TEXT NOT NULL, version INTEGER NOT NULL,
        PRIMARY KEY(scope, target)
      );
      CREATE TABLE IF NOT EXISTS community_usage (
        runId TEXT PRIMARY KEY, finishedAt INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL,
        inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER, cost REAL
      );
      CREATE INDEX IF NOT EXISTS community_usage_finished ON community_usage(finishedAt);
      CREATE TABLE IF NOT EXISTS community_entries (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        audience TEXT NOT NULL, groupName TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS community_events (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, start INTEGER NOT NULL,
        location TEXT NOT NULL, description TEXT NOT NULL, capacity INTEGER NOT NULL CHECK(capacity > 0),
        checkedIn INTEGER CHECK(checkedIn >= 0), version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS community_event_start ON community_events(start);
      CREATE TABLE IF NOT EXISTS community_bookings (
        eventId TEXT REFERENCES community_events(id), userId TEXT, seats INTEGER NOT NULL CHECK(seats >= 0),
        version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(eventId, userId)
      );
      CREATE TABLE IF NOT EXISTS community_checkins (
        eventId TEXT NOT NULL, userId TEXT NOT NULL, attendees INTEGER NOT NULL DEFAULT 1 CHECK(attendees > 0),
        adminId TEXT NOT NULL, checkedAt INTEGER NOT NULL, PRIMARY KEY(eventId, userId),
        FOREIGN KEY(eventId, userId) REFERENCES community_bookings(eventId, userId)
      );
      CREATE TABLE IF NOT EXISTS community_event_plans (
        eventId TEXT NOT NULL REFERENCES community_events(id), adminId TEXT NOT NULL, revision TEXT NOT NULL,
        plan TEXT NOT NULL, confirmedAt INTEGER NOT NULL, PRIMARY KEY(eventId, adminId, revision)
      );
      CREATE TABLE IF NOT EXISTS community_requests (
        id TEXT PRIMARY KEY, memberId TEXT NOT NULL, advisorId TEXT NOT NULL,
        share TEXT NOT NULL, createdAt INTEGER NOT NULL, roomId TEXT,
        status TEXT NOT NULL DEFAULT '待接手', version INTEGER NOT NULL DEFAULT 1, draft TEXT
      );
      CREATE TABLE IF NOT EXISTS community_replies (
        requestId TEXT REFERENCES community_requests(id), version INTEGER, text TEXT NOT NULL,
        confirmedAt INTEGER NOT NULL, sentAt INTEGER, PRIMARY KEY(requestId, version)
      );
    `)
    if (db.prepare('SELECT 1 FROM community_events LIMIT 1').get()) return
    const entry = db.prepare('INSERT INTO community_entries (id, kind, title, body, audience, groupName) VALUES (?, ?, ?, ?, ?, ?)')
    entry.run('preview', 'benefit', '开幕前的私人预览', '每季可携两位朋友参加一次闭馆导览。请提前七天告诉顾问想看的展览与到访时间。', 'group', '雅集会员')
    entry.run('library', 'benefit', '艺术书房借阅', '每月可借阅两册图录，保留三十天。由顾问安排到店自取或同城送还。', 'public', '')
    entry.run('studio', 'benefit', '手艺人工作室探访', '可预约陶艺、织物或漆器工坊的半日驻留，顾问会先与主理人核对档期和材料费。', 'group', '雅集会员')
    entry.run('booking', 'guide', '同行与改期', '活动开始前可在活动预约中调整人数或取消。每位会员最多预约四席。需要无障碍通道，请提前联系顾问。', 'public', '')
    entry.run('entrance', 'guide', '预览入场指引', '预览场从西侧庭院入馆，凭顾问发来的预约姓名签到。可在一层服务台借用折叠椅。', 'group', '雅集会员')
    entry.run('reception', 'guide', '接待手册', '礼宾台须在开场前四十八小时复核动线与到访人数，散场后由值班顾问核对签到表。', 'internal', '')

    const today = Date.parse(localTime(Date.now()).slice(0, 10) + 'T00:00:00+08:00')
    const weekday = new Date(today + 8 * hour).getUTCDay()
    const thisSaturday = today + (6 - weekday) * day
    const saturday = thisSaturday + 15.5 * hour > Date.now() ? thisSaturday : thisSaturday + 7 * day
    const event = db.prepare(`INSERT INTO community_events
      (id, title, category, start, location, description, capacity, checkedIn) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    event.run('gallery', '光的间隙 · 私人导览', '展览', saturday + 15.5 * hour, '上海 · 西岸澄光艺术中心',
      '周六下午，和策展人走进三位女性艺术家的摄影世界。十二人专场，展厅设有无障碍通道。', 12, null)
    event.run('tea', '一盏春山 · 茶席沙龙', '沙龙', saturday + day + 14 * hour, '上海 · 衡山路栖迟书房',
      '与制茶师对饮三款单丛，听她讲述一片茶园的四季。席间配有当季茶点。', 8, null)
    event.run('strings', '暮色里的弦乐四重奏', '音乐会', saturday + 7 * day + 19 * hour, '上海 · 苏河畔白厅',
      '围坐在演奏者身边，听一场近距离的室内乐。演出结束后，四位乐手会留下来和大家聊聊选曲。', 18, null)
    const past = monthStart(previousMonth())
    const history: [string, string, number, number | null][] = [
      ['纸上花园', '展览', 12, 9], ['收藏家的书房', '沙龙', 10, 6], ['留白与石', '展览', 8, 7],
      ['古谱新声', '音乐会', 0, 0], ['湖畔观鸟', '户外', 6, null],
    ]
    for (const [index, [title, category, seats, checkedIn]] of history.entries()) {
      const id = `archive-${index}`
      event.run(id, title, category, past + (index * 5 + 2) * day + 14 * hour, '上海', '', 20, checkedIn)
      if (seats) db.prepare('INSERT INTO community_bookings(eventId,userId,seats) VALUES (?, ?, ?)').run(id, 'demo:guests', seats)
    }
  })
}

export const person = ({ id, name }: User): Person => ({ id, name })

export function membership(db: DatabaseSync, userId: string) {
  const row = db.prepare('SELECT groupName, advisorId, version FROM community_members WHERE userId=?').get(userId)
  return { groupName: row ? String(row.groupName) : '雅集会员', advisorId: row?.advisorId, version: Number(row?.version ?? 0) }
}

export function memberFor(db: DatabaseSync, user: User, users: User[]): Member {
  const { groupName, advisorId, version } = membership(db, user.id)
  const advisors = users.filter(item => item.role === 'admin' && item.id !== user.id)
  const advisor = version ? advisors.find(item => item.id === advisorId) : advisors[0]
  return { ...person(user), groupName, advisor: advisor ? person(advisor) : null, version }
}

export function visibleEntries(db: DatabaseSync, scope: 'private' | 'group' | 'ops', groupName = ''): Entry[] {
  return db.prepare(`SELECT * FROM community_entries WHERE audience = 'public' OR ? = 'ops'
    OR (audience = 'group' AND ? = 'private' AND groupName = ?) ORDER BY rowid`)
    .all(scope, scope, groupName) as Entry[]
}

export function upcoming(db: DatabaseSync, userId: string): Activity[] {
  return db.prepare(`SELECT e.id, e.title, e.start, e.category, e.location, e.description, e.capacity,
    e.capacity - COALESCE(SUM(b.seats),0) AS remaining,
    COALESCE(MAX(b.seats) FILTER (WHERE b.userId=?),0) AS seats,
    COALESCE(MAX(b.version) FILTER (WHERE b.userId=?),0) AS version
    FROM community_events e LEFT JOIN community_bookings b ON b.eventId=e.id
    WHERE e.start > ? GROUP BY e.id ORDER BY e.start`).all(userId, userId, Date.now()) as Activity[]
}

export function reserve(base: Base, user: User, eventId: string, seats: number, version: number) {
  const event = upcoming(base.db, user.id).find(item => item.id === eventId)
  if (!event) throw new UserError('活动已开始或已下架。', 409)
  if (event.seats === seats) return
  if (base.db.prepare('SELECT 1 FROM community_checkins WHERE eventId=? AND userId=?').get(eventId, user.id)) {
    throw new UserError('已现场签到，无法变更预约。', 409)
  }
  if (event.version !== version) throw new UserError('预约已变更，请核对当前人数。', 409)
  if (seats > event.remaining + event.seats) throw new UserError('剩余席位不足，请调整人数。', 409)
  base.db.prepare(`INSERT INTO community_bookings (eventId,userId,seats) VALUES (?, ?, ?)
    ON CONFLICT(eventId,userId) DO UPDATE SET seats=excluded.seats,version=version+1`).run(eventId, user.id, seats)
  for (const { id } of base.users()) base.notify(id, 'community', eventId)
}
