import type { DatabaseSync } from 'node:sqlite'
import type { Member, MemberLevel, MembershipPolicy, Plan, Upgrade } from '../contracts/membership.ts'
import type { User } from '../contracts/index.ts'

export function initMembership(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS membership_policy (
    id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS membership_users (
    userId TEXT PRIMARY KEY, level TEXT NOT NULL DEFAULT 'free', expiresAt INTEGER,
    version INTEGER NOT NULL DEFAULT 0, enrolled INTEGER NOT NULL DEFAULT 1, pending TEXT
  );
  CREATE TABLE IF NOT EXISTS membership_operations (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL
  )`)
}

export function enroll(db: DatabaseSync, userId: string) {
  db.prepare('INSERT OR IGNORE INTO membership_users(userId) VALUES (?)').run(userId)
}

export function membershipPolicy(db: DatabaseSync, modelIds: string[]): MembershipPolicy {
  const saved = db.prepare('SELECT policy FROM membership_policy WHERE id=1').get()
  if (saved) return JSON.parse(String(saved.policy))
  return {
    version: 0, enabled: false,
    plans: [
      { level: 'free', allowedModels: modelIds.slice(0, 1), dailyTokens: 100000, dailyBudgetMicros: null, priceMicros: 0 },
      { level: 'vip', allowedModels: modelIds.slice(0, 3), dailyTokens: 500000, dailyBudgetMicros: null, priceMicros: null },
      { level: 'pro', allowedModels: modelIds, dailyTokens: 2000000, dailyBudgetMicros: null, priceMicros: null },
    ],
  }
}

type Row = { level: MemberLevel; expiresAt: number | null; version: number; enrolled: number; pending: string | null }

function status(db: DatabaseSync, id: string, policy: MembershipPolicy, at: number) {
  const row = db.prepare('SELECT * FROM membership_users WHERE userId=?').get(id) as Row | undefined
  const active = row?.expiresAt != null && row.expiresAt > at
  const level: MemberLevel = active ? row.level : 'free'
  return {
    level, expiresAt: active ? row.expiresAt : null, version: row?.version ?? 0,
    managed: policy.enabled || !!row?.enrolled,
    pending: row?.pending ? JSON.parse(row.pending) as Upgrade : null,
  }
}

export function member(db: DatabaseSync, user: User, policy: MembershipPolicy, at = Date.now()): Member {
  return { user, ...status(db, user.id, policy, at) }
}

// The caller excludes admins, public assistants and operations accounts.
export function activePlan(db: DatabaseSync, id: string, modelIds: string[], at = Date.now()): Plan | undefined {
  const policy = membershipPolicy(db, modelIds)
  const current = status(db, id, policy, at)
  if (current.managed) return policy.plans.find(plan => plan.level === current.level)
}

export function dayStart(at = Date.now()) {
  const offset = 8 * 3600_000
  return Math.floor((at + offset) / 86400_000) * 86400_000 - offset
}
