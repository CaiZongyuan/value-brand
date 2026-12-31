// Disposable SQL prototype. Only run inside the scratch container created by run.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const file = '/prototype/PROTOTYPE.sqlite'

export async function open(engine, { create = false } = {}) {
  if (engine === 'postgres') {
    const { Client } = await import('pg')
    const conn = new Client({ host: '127.0.0.1', port: 5432, database: 'prototype', user: 'postgres',
      password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 3000, statement_timeout: 8000 })
    await conn.connect()
    return {
      engine, close: () => conn.end(), script: sql => conn.query(sql),
      async rows(sql, ...params) {
        let i = 0
        const result = await conn.query(sql.replaceAll('?', () => '$' + ++i), params)
        return result.rows
      },
    }
  }
  assert.equal(engine, 'sqlite')
  const conn = new DatabaseSync('file:' + file + (create ? '?mode=rwc' : '?mode=rw'))
  conn.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
  if (create) conn.exec('PRAGMA journal_mode=WAL')
  assert.equal(conn.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  const prepared = new Map()
  return {
    engine, close: () => conn.close(), script: sql => conn.exec(sql),
    rows(sql, ...params) {
      const stmt = prepared.get(sql) ?? conn.prepare(sql)
      prepared.set(sql, stmt)
      return stmt.all(...params).map(row => ({ ...row }))
    },
  }
}

// Both triggers compact invalidations and coalesce pending hints, never the receipts.
const trigger = `INSERT INTO auth_outbox(user_id, seq) VALUES (NEW.user_id, NEW.seq)
     ON CONFLICT(user_id, session_id) DO UPDATE SET seq=excluded.seq;
   DELETE FROM auth_changes WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace'
     AND seq <= (SELECT seq FROM auth_changes
       WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace'
       ORDER BY seq DESC LIMIT 1 OFFSET 64);`

export async function initialize(db) {
  const sqlite = db.engine === 'sqlite'
  const layout = sqlite ? ' WITHOUT ROWID' : ''
  await db.script(`
    CREATE TABLE instance(id TEXT PRIMARY KEY);
    INSERT INTO instance VALUES ('local');
    CREATE TABLE auth_session(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at BIGINT NOT NULL);
    CREATE TABLE light_spaces(id TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE light_space_members(space_id TEXT REFERENCES light_spaces, user_id TEXT NOT NULL,
      role TEXT NOT NULL, status TEXT NOT NULL, invite_id TEXT UNIQUE);
    CREATE UNIQUE INDEX seat ON light_space_members(space_id,user_id) WHERE status IN ('active','pending');
    CREATE TABLE light_space_edits(space_id TEXT REFERENCES light_spaces, user_id TEXT, request_id TEXT,
      version INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(space_id,user_id,request_id))${layout};
    CREATE TABLE auth_changes(user_id TEXT, seq INTEGER, kind TEXT NOT NULL, key TEXT NOT NULL,
      PRIMARY KEY(user_id,seq))${layout};
    CREATE INDEX light_space_changes ON auth_changes(user_id,key,seq) WHERE kind='lightSpace';
    CREATE TABLE auth_outbox(user_id TEXT, session_id TEXT DEFAULT '', seq INTEGER NOT NULL,
      PRIMARY KEY(user_id,session_id))${layout};
    CREATE TABLE tasks(id TEXT PRIMARY KEY, device TEXT, generation INTEGER, expires INTEGER, done INTEGER);
    INSERT INTO tasks VALUES ('watch','phone',0,0,0);
  `)
  if (sqlite) {
    await db.script(`CREATE TRIGGER auth_change_pending AFTER INSERT ON auth_changes BEGIN ${trigger} END;`)
  } else {
    await db.script(`
      CREATE TABLE heads(user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE FUNCTION pending() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN ${trigger} RETURN NEW; END $$;
      CREATE TRIGGER auth_change_pending AFTER INSERT ON auth_changes FOR EACH ROW EXECUTE FUNCTION pending();`)
  }
  await db.rows("INSERT INTO auth_session VALUES ('expired','bob',0)")
  await seed(db, 'home', 'alice', 'bob')
}

export async function seed(db, space, owner, editor) {
  const state = JSON.stringify({ items: [{ id: 'rain', text: 'Umbrella', checked: false }] })
  await db.rows('INSERT INTO light_spaces VALUES (?,1,?)', space, state)
  for (const user of [owner, editor]) {
    await db.rows('INSERT INTO auth_session VALUES (?,?,?) ON CONFLICT DO NOTHING',
      'session-' + user, user, Date.now() + 3600000)
    await db.rows("INSERT INTO light_space_members VALUES (?,?,?,'active',?)",
      space, user, user === owner ? 'owner' : 'editor', user === owner ? null : space + '-invite')
  }
}

async function notify(db, space, extra) {
  const users = await db.rows(`SELECT user_id FROM light_space_members
    WHERE space_id=? AND status='active'`, space)
  const recipients = new Set(users.map(row => row.user_id))
  if (extra) recipients.add(extra)
  // Serialize only overlapping recipients in PG. Every writer must acquire heads in the same order.
  for (const user of [...recipients].sort()) {
    if (db.engine === 'sqlite') {
      await db.rows(`INSERT INTO auth_changes SELECT ?,coalesce(max(seq),0)+1,'lightSpace',?
        FROM auth_changes WHERE user_id=?`, user, space, user)
    } else {
      await db.rows(`WITH next AS (INSERT INTO heads VALUES (?,1)
        ON CONFLICT(user_id) DO UPDATE SET seq=heads.seq+1 RETURNING user_id,seq)
        INSERT INTO auth_changes SELECT user_id,seq,'lightSpace',? FROM next`, user, space)
    }
  }
}

async function apply(db, cmd, current) {
  const { user, space, op, invite, version, request, checked } = cmd
  const [access] = await db.rows(`SELECT role,coalesce(invite_id,space_id) AS item_grant
    FROM light_space_members WHERE space_id=? AND user_id=? AND status='active'`, space, user)
  if (op === 'accept') {
    const accepted = await db.rows(`UPDATE light_space_members SET status='active'
      WHERE space_id=? AND user_id=? AND invite_id=? AND status='pending' RETURNING user_id`, space, user, invite)
    return accepted.length ? 'accepted' : 404
  }
  if (!access) return 404
  if (op === 'invite' || op === 'remove') {
    if (access.role !== 'owner') return 403
    if (op === 'invite') {
      await db.rows("INSERT INTO light_space_members VALUES (?,'bob',?,'pending',?)", space, cmd.role, invite)
      return 'invited'
    }
    const revoked = await db.rows(`UPDATE light_space_members SET status='revoked'
      WHERE space_id=? AND user_id='bob' AND status='active' RETURNING user_id`, space)
    if (!revoked.length) return 404
    await db.rows("DELETE FROM light_space_edits WHERE space_id=? AND user_id='bob'", space)
    await db.rows('UPDATE light_spaces SET version=version+1 WHERE id=?', space)
    return 'removed'
  }
  assert.equal(op, 'check')
  if (!['owner', 'editor'].includes(access.role)) return 403
  if (access.item_grant !== invite) return 409
  const payload = ['item', version, invite, { op, itemId: 'rain', checked }]
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const [prior] = await db.rows(`SELECT version,fingerprint FROM light_space_edits
    WHERE space_id=? AND user_id=? AND request_id=?`, space, user, request)
  if (prior) return prior.version === version && prior.fingerprint === fingerprint ? 'replayed' : 409
  const state = JSON.parse(current.state)
  state.items[0].checked = checked
  const updated = await db.rows(`UPDATE light_spaces SET state=?,version=version+1
    WHERE id=? AND version=? RETURNING version`, JSON.stringify(state), space, version)
  if (!updated.length) return 409
  await db.rows('INSERT INTO light_space_edits VALUES (?,?,?,?,?)', space, user, request, version, fingerprint)
  await db.rows('DELETE FROM light_space_edits WHERE space_id=? AND version<=?', space, version - 64)
  return 'applied'
}

export async function write(db, cmd, { beforeCommit, afterLock } = {}) {
  const pg = db.engine === 'postgres'
  const start = performance.now()
  await db.rows(pg ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN IMMEDIATE')
  try {
    const begun = performance.now()
    const [current] = await db.rows('SELECT state FROM light_spaces WHERE id=?' + (pg ? ' FOR UPDATE' : ''), cmd.space)
    const lockMs = pg ? performance.now() - begun : begun - start
    if (afterLock) await afterLock()
    const authenticated = await db.rows(`SELECT 1 FROM auth_session
      WHERE id=? AND user_id=? AND expires_at>? AND (SELECT id FROM instance)=?` + (pg ? ' FOR SHARE' : ''),
      cmd.session ?? 'session-' + cmd.user, cmd.user, Date.now(), cmd.instance ?? 'local')
    const status = authenticated.length ? await apply(db, cmd, current) : 401
    const notifyStart = performance.now()
    if (typeof status === 'string' && status !== 'replayed') {
      await notify(db, cmd.space, ['removed', 'invited'].includes(status) ? 'bob' : undefined)
    }
    const notifyMs = performance.now() - notifyStart
    if (beforeCommit) beforeCommit()
    await db.rows(typeof status === 'number' ? 'ROLLBACK' : 'COMMIT')
    return { status, lockMs, notifyMs, writeMs: performance.now() - start }
  } catch (error) {
    await db.rows('ROLLBACK')
    throw error
  }
}

export async function sync(db, user, cursor) {
  if (cursor && !(await db.rows('SELECT 1 FROM auth_changes WHERE user_id=? AND seq=?', user, cursor)).length) {
    return 409
  }
  return db.rows('SELECT seq,kind,key FROM auth_changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT 100', user, cursor)
}

// Synthetic clock; one atomic statement is the entire claim or fenced completion.
export async function lease(db, { now, generation, device = 'phone' }) {
  const rows = generation === undefined
    ? await db.rows(`UPDATE tasks SET generation=generation+1,expires=?
        WHERE id='watch' AND device=? AND done=0 AND expires<=? RETURNING generation`, now + 20, device, now)
    : await db.rows(`UPDATE tasks SET done=1 WHERE id='watch' AND device=? AND done=0
        AND generation=? AND expires>? RETURNING generation`, device, generation, now)
  return rows[0]?.generation ?? null
}
