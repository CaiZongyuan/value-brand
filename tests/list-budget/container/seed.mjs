import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

// Run migrations via value-brand-control, then seed the database before measurement starts.
const count = Number(process.argv[2])
assert([0, 1000].includes(count))

const child = spawn('value-brand-control', ['--instance'], {
  env: { ...process.env, DATA_DIR: '/data', HOST: '127.0.0.1', PORT: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const closed = new Promise((resolve) => child.once('close', resolve))
try {
  await new Promise((resolve, reject) => {
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const timer = setTimeout(() => { rl.close(); reject(new Error('migration startup timeout')) }, 30_000)
    rl.on('line', (line) => {
      try {
        if (JSON.parse(line.trim()).address) {
          clearTimeout(timer)
          rl.close()
          resolve()
        }
      } catch {}
    })
    closed.then(() => { clearTimeout(timer); rl.close(); reject(new Error('control-plane exited before ready')) })
  })
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000))])
  }
}

const db = new DatabaseSync('/data/app.sqlite')
try {
  const accounts = ['user1', 'user2', 'admin'].map(name =>
    db.prepare('SELECT id FROM auth_user WHERE email=?').get(name + '@example.test').id)
  const idFor = n => 'acf04000-eeb1-450a-b221-' + String(n).padStart(12, '0')
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const bytes = value => Buffer.byteLength(JSON.stringify(value))
  const space = db.prepare(`INSERT INTO light_spaces
    (ownerId,requestId,bytes,id,kind,title,state,version,updatedAt,fingerprint)
    VALUES (?,?,?,?,'list',?,?,1,?,?)`)
  const member = db.prepare(`INSERT INTO light_space_members
    (spaceId,requestId,inviteId,userId,role,status) VALUES (?,?,?,?,?,'active')`)
  const plan = db.prepare('INSERT INTO light_watches(id,owner,requestId,data,wakeAt) VALUES (?,?,?,?,?)')
  const template = db.prepare(`INSERT INTO light_app_shares
    (ownerId,requestId,bytes,id,kind,title,expiresAt,items,fingerprint)
    VALUES (?,?,?,?,'template',?,?,?,?)`)
  const content = JSON.stringify({ items: Array.from({ length: 20 }, (_, i) =>
    ({ id: 'i' + i, text: '物品' + i, checked: false })) })
  const now = Date.now()
  const day = 86_400_000

  db.exec('BEGIN IMMEDIATE')
  for (let i = 0; i < count; i++) {
    const id = idFor(i)
    const ownerId = accounts[i % 3]
    const requestId = idFor(1000 + i)
    const title = '家庭清单' + i
    const fingerprint = hash(['list', title, null, content])
    const metadata = { id, ownerId, requestId, kind: 'list', title, version: 1, updatedAt: now, hash: fingerprint }
    const invites = ['editor', 'viewer'].map((role, j) => ({ id, role, recipientId: accounts[(i + j + 1) % 3],
      requestId: idFor(2000 + 2 * i + j), inviteId: idFor(4000 + 2 * i + j) }))
    const charge = bytes(metadata) + Buffer.byteLength(content) + bytes(invites[0]) + bytes(invites[1])
    space.run(ownerId, requestId, charge, id, title, content, now, fingerprint)
    member.run(id, '', null, ownerId, 'owner')
    for (const invite of invites) member.run(id, invite.requestId, invite.inviteId, invite.recipientId, invite.role)

    const watch = { id: idFor(6000 + i), next: now + day, deadline: now + 2 * day, state: 'active', version: 1,
      intervalMinutes: 1440, url: 'https://example.invalid/quote', field: 'price', currency: 'USD', target: 1,
      zone: 'UTC', locale: 'en', history: [], checks: 0, reason: null, hit: null }
    const data = { protocol: 1, owner: ownerId, roomId: id, watch, sends: 0 }
    plan.run(watch.id, ownerId, idFor(7000 + i), JSON.stringify(data), watch.next)
    const items = [{ text: '物品' + i, checked: false }]
    const link = { id: id.replaceAll('-', ''), kind: 'template', title, expiresAt: now + 7 * day,
      ownerId, requestId: idFor(8000 + i), fingerprint: hash({ requestId: idFor(8000 + i), kind: 'template', title, items }) }
    template.run(ownerId, link.requestId, bytes(link) + bytes(items), link.id, title, link.expiresAt,
      JSON.stringify(items), link.fingerprint)
  }
  db.exec('COMMIT')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
} finally {
  db.close()
}
