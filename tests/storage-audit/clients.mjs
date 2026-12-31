import assert from 'node:assert/strict'
import { once } from 'node:events'
import { statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { file, lease, open, seed, sync, write } from './store.mjs'

const warmup = 16
const count = 200

async function series(db, requests, start, length) {
  const samples = []
  // Closed loop, one outstanding request per logical writer. Include service of earlier requests.
  const queuedAt = Array(requests.length).fill(performance.now())
  for (let version = start; version < start + length; version++) {
    for (const [i, job] of requests.entries()) {
      const queueMs = performance.now() - queuedAt[i]
      const sample = await write(db, { op: 'check', space: job.space, user: job.owner, invite: job.space,
        request: 'request-' + version, version, checked: version % 2 === 1 })
      queuedAt[i] = performance.now()
      assert.equal(sample.status, 'applied')
      samples.push({ ...sample, queueMs, totalMs: queueMs + sample.writeMs })
    }
  }
  return samples
}

// A dedicated thread and connection per contender. Synchronize after opening and warming all clients.
if (!isMainThread) {
  const { engine, job } = workerData
  const db = await open(engine)
  if (job.load) await series(db, job.load, 1, warmup)
  parentPort.postMessage('ready')
  await once(parentPort, 'message')
  let result
  if (job.load) result = await series(db, job.load, warmup + 1, count)
  else if (job.lease) result = await lease(db, job.lease)
  else result = await write(db, job)
  const end = performance.now()
  await db.close()
  parentPort.postMessage({ result, end })
}

export async function clients(engine, jobs) {
  const workers = jobs.map(job => new Worker(import.meta.filename, { workerData: { engine, job } }))
  await Promise.all(workers.map(worker => once(worker, 'message')))
  return () => Promise.all(workers.map(async worker => {
    const done = once(worker, 'message')
    worker.postMessage('start')
    const [message] = await done
    return message
  }))
}

const round = n => Math.round(n * 1000) / 1000
function distribution(samples) {
  assert(samples.length > 0)
  samples.sort((a, b) => a - b)
  return [0.5, 0.95, 0.99, 1].map(p => round(samples[Math.ceil(samples.length * p) - 1]))
}

async function trial(db, prefix, writers, shared, queued) {
  const jobs = []
  for (let i = 0; i < writers; i++) {
    const space = prefix + '-' + i
    const pair = shared ? prefix : space
    const owner = pair + '-a'
    const editor = pair + '-b'
    await seed(db, space, owner, editor)
    jobs.push({ space, owner, editor })
  }
  const connections = queued ? [{ load: jobs }] : jobs.map(job => ({ load: [job] }))
  const startClients = await clients(db.engine, connections)
  const reads = []
  let complete = false
  const cpu = process.cpuUsage()
  const start = performance.now()
  async function observe() {
    while (!complete) {
      const readStart = performance.now()
      const page = await sync(db, jobs[0].editor, 0)
      reads.push(performance.now() - readStart)
      assert(page.length > 0 && page.every((row, i) => i === 0 || row.seq > page[i - 1].seq))
      await sleep(1)
    }
  }
  const [replies] = await Promise.all([startClients().finally(() => { complete = true }), observe()])
  const usage = process.cpuUsage(cpu)
  const elapsed = Math.max(...replies.map(reply => reply.end)) - start
  const samples = replies.flatMap(reply => reply.result)
  assert.equal(samples.length, writers * count)
  for (const { space, owner, editor } of jobs) {
    const [row] = await db.rows('SELECT version FROM light_spaces WHERE id=?', space)
    assert.equal(row.version, warmup + count + 1)
    const edits = await db.rows('SELECT version FROM light_space_edits WHERE space_id=? ORDER BY version', space)
    assert.equal(edits.length, 64)
    assert.equal(edits[0].version, warmup + count - 63)
    const expired = await write(db, { op: 'check', space, user: owner, invite: space,
      request: 'request-1', version: 1, checked: true })
    assert.equal(expired.status, 409)
    for (const user of [owner, editor]) {
      const expected = (warmup + count) * (shared ? writers : 1)
      const changes = await db.rows('SELECT seq FROM auth_changes WHERE user_id=? AND key=?', user, space)
      assert.equal(changes.length, 64)
      const [pending] = await db.rows('SELECT seq FROM auth_outbox WHERE user_id=?', user)
      assert.equal(pending.seq, expected)
      assert.equal(await sync(db, user, 1), 409)
    }
  }
  return { writers, shared, connections: connections.length, writes: samples.length,
    writesPerSec: round(samples.length * 1000 / elapsed),
    nodeCpuMs: round((usage.user + usage.system) / 1000), reads: reads.length, syncMs: distribution(reads),
    writeMs: distribution(samples.map(s => s.totalMs)), queueMs: distribution(samples.map(s => s.queueMs)),
    lockMs: distribution(samples.map(s => s.lockMs)),
    notifyMs: distribution(samples.map(s => s.notifyMs)) }
}

export async function measure(db) {
  const trials = []
  const sqlite = db.engine === 'sqlite'
  for (const [writers, shared] of [[1, false], [4, false], [4, true]]) {
    trials.push(await trial(db, 'trial-' + trials.length, writers, shared, false))
    if (sqlite && writers > 1) trials.push(await trial(db, 'queue-' + trials.length, writers, shared, true))
  }
  const result = { warmup, trials, nodePeakRssKiB: process.resourceUsage().maxRSS }
  if (sqlite) {
    result.synchronous = (await db.rows('PRAGMA synchronous'))[0].synchronous
    result.autoCheckpointPages = (await db.rows('PRAGMA wal_autocheckpoint'))[0].wal_autocheckpoint
    assert.equal(result.synchronous, 2)
    result.syncPlan = (await db.rows(
      'EXPLAIN QUERY PLAN SELECT seq,kind,key FROM auth_changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT 100',
      'alice', 1)).map(row => row.detail)
    result.walBytes = statSync(file + '-wal').size
    const start = performance.now()
    const [checkpoint] = await db.rows('PRAGMA wal_checkpoint(PASSIVE)')
    result.checkpoint = { ...checkpoint, ms: round(performance.now() - start) }
    assert.equal(checkpoint.log, checkpoint.checkpointed)
  } else {
    const [settings] = await db.rows(`SELECT current_setting('fsync') AS fsync,
      current_setting('synchronous_commit') AS synchronous_commit`)
    assert.deepEqual(settings, { fsync: 'on', synchronous_commit: 'on' })
    result.settings = settings
  }
  return result
}
