import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { clients, measure } from './clients.mjs'
import { file, initialize, lease, open, sync, write } from './store.mjs'

assert.equal(import.meta.dirname, '/prototype', 'Use node tests/storage-audit/run.mjs for an isolated database')
const [engine, phase] = process.argv.slice(2)
const bob = { op: 'check', space: 'home', user: 'bob', invite: 'home-invite', checked: true }
const alice = { ...bob, user: 'alice', invite: 'home' }
const third = { ...bob, request: 'lost-reply', version: 3 }
const four = makeJob => Array.from({ length: 4 }, (_, i) => makeJob(i))

async function race(jobs) {
  const run = await clients(engine, jobs)
  return (await run()).map(reply => reply.result)
}

async function expect(db, command, status) {
  assert.equal((await write(db, command)).status, status)
}

async function snapshot(db, version, checked, receipts, last, pending = true) {
  const [space] = await db.rows("SELECT version,state FROM light_spaces WHERE id='home'")
  assert.equal(space.version, version)
  assert.equal(JSON.parse(space.state).items[0].checked, checked)
  const edits = await db.rows("SELECT version FROM light_space_edits WHERE space_id='home' ORDER BY version")
  assert.deepEqual(edits.map(e => e.version), receipts)
  for (const user of ['alice', 'bob']) {
    const log = await sync(db, user, 0)
    assert.deepEqual(log, Array.from({ length: last }, (_, i) => ({ seq: i + 1, kind: 'lightSpace', key: 'home' })))
    const hints = await db.rows('SELECT seq FROM auth_outbox WHERE user_id=?', user)
    assert.deepEqual(hints, pending && last ? [{ seq: last }] : [])
  }
}

async function prepare(db) {
  await initialize(db)
  const command = { ...bob, request: 'first', version: 1 }
  for (const invalid of [{ session: 'expired' }, { session: 'session-alice' }, { instance: 'other' }]) {
    await expect(db, { ...command, ...invalid }, 401)
  }
  await assert.rejects(write(db, command, { beforeCommit() { throw new Error('injected') } }), /injected/)
  await snapshot(db, 1, false, [], 0)
  const cas = await race(four(i => ({ ...command, request: 'race-' + i })))
  assert.deepEqual(cas.map(x => x.status).sort(), [409, 409, 409, 'applied'])
  const second = { ...bob, version: 2, request: 'same', checked: false }
  const duplicates = await race(four(() => second))
  assert.deepEqual(duplicates.map(x => x.status).sort(), ['applied', 'replayed', 'replayed', 'replayed'])
  await expect(db, { ...second, checked: true }, 409)
  await db.rows('DELETE FROM auth_outbox WHERE seq=1')
  await snapshot(db, 3, false, [1, 2], 2)
  return { authorizationDenied: 3, rollback: true, casWinners: 1, duplicateReplays: 3 }
}

async function recover(db) {
  await snapshot(db, 4, true, [1, 2, 3], 3, false)
  const page = await sync(db, 'alice', 1)
  assert.deepEqual(page.map(row => row.seq), [2, 3])
  await expect(db, third, 'replayed')
  await expect(db, { ...bob, request: 'same', version: 2, checked: false }, 'replayed')
  await snapshot(db, 4, true, [1, 2, 3], 3, false)

  // Queue an edit behind a revocation. It must recheck membership after the lock is granted.
  const remove = { ...alice, op: 'remove' }
  const waiting = await clients(engine, [{ ...bob, request: 'queued', version: 4 }])
  let reply
  const revoke = await write(db, remove, { async afterLock() {
    reply = waiting()
    await sleep(100)
  } })
  assert.equal(revoke.status, 'removed')
  const [{ result }] = await reply
  assert.equal(result.status, 404)
  assert(result.lockMs >= 50, 'Queued request missed the 100 ms contention window')
  await expect(db, third, 404)
  await snapshot(db, 5, true, [], 4)
  for (const role of ['viewer', 'editor']) {
    const invite = 'new-' + role
    await expect(db, { ...alice, op: 'invite', role, invite }, 'invited')
    await expect(db, third, 404)
    await expect(db, { ...bob, op: 'accept', invite }, 'accepted')
    if (role === 'viewer') {
      await expect(db, { ...third, invite, version: 5 }, 403)
      await expect(db, remove, 'removed')
    }
  }
  await expect(db, { ...third, version: 6 }, 409)
  await expect(db, third, 409)
  await expect(db, { ...third, invite: 'new-editor', checked: false, version: 6 }, 'applied')
  await snapshot(db, 7, false, [6], 10)
  return { committedOnce: true, noHintAfter1: page.map(row => row.seq), revoked: result.status,
    held100msLockMs: Math.round(result.lockMs * 1000) / 1000, finalVersion: 7, finalSeq: 10 }
}

async function leases(db) {
  const contend = async (now, generation) => (await race(four(() => ({ lease: { now, generation } })))).filter(Boolean)
  assert.equal(await lease(db, { now: 0, device: 'other' }), null)
  assert.deepEqual(await contend(0), [1])
  assert.equal(await lease(db, { now: 19 }), null)
  assert.equal(await lease(db, { now: 20, generation: 1 }), null)
  assert.deepEqual(await contend(20), [2])
  assert.equal(await lease(db, { now: 21, generation: 1 }), null)
  assert.equal(await lease(db, { now: 21, generation: 2, device: 'other' }), null)
  assert.deepEqual(await contend(21, 2), [2])
  assert.equal(await lease(db, { now: 41 }), null)
  return { contenders: 4, initialClaims: 1, takeovers: 1, staleRejected: true, completions: 1 }
}

async function unavailable() {
  const sqlite = engine === 'sqlite'
  if (sqlite) renameSync(file, file + '.offline')
  try {
    await assert.rejects(open(engine), sqlite ? { errcode: 14 } : { code: 'ECONNREFUSED' })
    return sqlite ? 'SQLITE_CANTOPEN' : 'ECONNREFUSED'
  } finally {
    if (sqlite) renameSync(file + '.offline', file)
  }
}

async function execute() {
  if (phase === 'unavailable') return unavailable()
  const db = await open(engine, { create: phase === 'prepare' })
  try {
    switch (phase) {
      case 'prepare': return await prepare(db)
      case 'uncommitted':
        await write(db, third, { beforeCommit() { process.exit(71) } })
        throw new Error('Expected exit before commit')
      case 'unacknowledged':
        await snapshot(db, 3, false, [1, 2], 2)
        await expect(db, third, 'applied')
        return process.exit(72)
      case 'disconnect':
        await snapshot(db, 4, true, [1, 2, 3], 3)
        await db.rows('DELETE FROM auth_outbox')
        return { uncommittedRolledBack: true, hintsDiscarded: 2 }
      case 'recover': return { ...await recover(db), lease: await leases(db) }
      case 'measure': return await measure(db)
      default: throw new Error('Unknown phase')
    }
  } finally {
    await db.close()
  }
}

console.log(JSON.stringify(await execute()))
