import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { distribution, emit, monitor, ms, now } from './metrics.mjs'

const MiB = 1024 * 1024
const length = 65536

export async function attachments(io) {
  // One user per size keeps each workload below the production 64 MiB/min multipart limit.
  for (const [mib, attempts, account] of [[1, 16, io.users[0]], [8, 7, io.users[1]]]) {
    const boundary = 'fioly-test-upload-boundary'
    const prefix = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"' +
      '\r\nContent-Type: text/plain\r\n\r\n')
    const suffix = Buffer.from('\r\n--' + boundary + '--\r\n')
    const file = Buffer.alloc(mib * MiB)
    for (let j = 0; j < file.length; j++) file[j] = 32 + ((j * 17 + (j >>> 12)) % 95)
    const body = Buffer.concat([prefix, file, suffix])
    const headers = { 'content-type': 'multipart/form-data; boundary=' + boundary }
    const rows = []
    const measure = monitor()
    for (let i = 0; i < attempts; i++) {
      const sample = {}
      rows.push(sample)
      body[prefix.length] = 65 + i
      const expected = body.subarray(prefix.length, prefix.length + file.length)
      try {
        const uploaded = await io.request('files', account, body, { headers })
        sample.uploadMs = uploaded.duration
        io.check(uploaded.data.size === expected.length, 'wrong size')
        const route = 'files/' + uploaded.data.id
        const full = await io.request(route, account, undefined, { binary: true })
        io.check(full.data.equals(expected), 'wrong content')
        sample.downloadMs = full.duration
        const from = i === 0 ? expected.length - length : 12345 + 7823 * i
        const range = from + '-' + (from + length - 1)
        const part = await io.request(route, account, undefined, { binary: true, expected: [206], headers: { range: 'bytes=' + range } })
        io.check(part.headers.get('content-range') === 'bytes ' + range + '/' + expected.length
          && part.data.equals(expected.subarray(from, from + length)), 'wrong range')
        sample.rangeMs = part.duration
        if (i === 0) {
          const invalid = await io.request(route, account, undefined, { binary: true, expected: [416],
            headers: { range: 'bytes=' + expected.length + '-' } })
          sample.unsatisfied = invalid.status
        }
      } catch (error) {
        io.problem('attachment flow')
        sample.error = error.message
      }
    }
    const resources = measure()
    const verified = rows.filter(r => !r.error).length
    const saved = io.db.prepare("SELECT count(*) n FROM files_attachments WHERE size=? AND state='ready'").get(file.length).n
    if (saved !== attempts) io.problem('persisted attachment count')
    const summary = { attempts, saved, verified, flowsPerSec: ms(1000 * verified / resources.elapsedMs) }
    for (const key of ['uploadMs', 'downloadMs', 'rangeMs']) summary[key] = distribution(rows.map(row => row[key]))
    emit('file-' + mib + 'MiB', summary, { multipartBytes: body.length, fileBytes: file.length, rangeBytes: length, rows, resources })
  }
}

function usage(db, minId) {
  const calls = db.prepare('SELECT state,count(*) n,sum(inputTokens) inputTokens,sum(outputTokens) outputTokens,' +
    'sum(totalTokens) tokens,sum(costMicros) costMicros,count(costMicros) priced FROM agent_model_calls ' +
    'WHERE id>? GROUP BY state').all(minId)
  return { calls, attempts: calls.reduce((sum, row) => sum + row.n, 0) }
}
function lastCall(db) {
  return db.prepare('SELECT coalesce(max(id),0) id FROM agent_model_calls').get().id
}

async function tasks(io, n) {
  const { db, api, users: [user] } = io
  const topics = new Map()
  for (let i = 0; i < n; i++) {
    const room = await api('conversations', user, { kind: 'topic', title: 'Test ' + i })
    topics.set(room.id, { path: 'conversations/' + room.id + '/messages', row: {} })
  }
  io.check(topics.size === n, 'need independent topics')
  const last = lastCall(db)
  const minRun = db.prepare('SELECT coalesce(max(rowid),0) id FROM chat_runs').get().id
  const queue = db.prepare("SELECT count(*) FILTER(WHERE status='queued') queued, count(*) FILTER(WHERE status='running') running " +
    'FROM chat_runs WHERE rowid>?')
  let cursor = io.cursor(user)
  const measure = monitor()
  const start = now()
  const batch = [...topics.values()]
  const posts = batch.map(async task => {
    task.start = now()
    task.row.driverDelayMs = ms(task.start - start)
    try {
      const result = await io.request(task.path, user, { text: 'Reply OK', clientMessageId: randomUUID() })
      task.row.acceptMs = result.duration
      task.source = result.data.id
    } catch (error) {
      task.row.error = error.message
      task.row.status = 'submitFailed'
    }
  })
  const submitted = Promise.all(posts)
  let maxQueued = 0
  let maxRunning = 0
  let polls = 0
  // Poll the account cursor, then read only invalidated rooms. The driver never uses SQLite for delivery.
  while (now() - start < 90000 && batch.some(task => !task.row.status)) {
    await wait(50)
    const { queued, running } = queue.get(minRun)
    maxQueued = Math.max(maxQueued, queued)
    maxRunning = Math.max(maxRunning, running)
    const page = await api('sync?compact=1&after=' + cursor, user)
    polls++
    const changed = new Set(page.changes.filter(c => c.kind === 'conversation').map(c => c.key))
    await Promise.all([...changed].map(async id => {
      const task = topics.get(id)
      if (!task || task.row.status) return
      const history = await api(task.path, user)
      const reply = history.find(m => m.runId)
      if (!reply) return
      const elapsed = ms(now() - task.start)
      if (reply.text.startsWith('【')) task.row.visibleMs ??= elapsed
      if (reply.status === 'streaming') return
      task.row.status = reply.status
      task.replyTo = reply.replyTo
      task.row.deliveredMs = elapsed
      task.row.valid = history.length === 2 && reply.status === 'sent' && reply.text.endsWith('Reply OK')
    }))
    cursor = page.cursor
  }
  await submitted
  const resources = measure()
  const records = db.prepare(`SELECT a.startedAt-m.createdAt AS queueMs,
    json_extract(a.progress,'$.rounds[0].firstTokenMs') modelTtftMs,
    json_extract(a.progress,'$.firstTokenMs') agentTtftMs, json_extract(a.progress,'$.durationMs') agentMs,
    json_extract(a.progress,'$.errorCode') errorCode, r.status persisted,
    (SELECT count(*) FROM chat_tool_steps t WHERE t.runId=r.id) tools,
    (SELECT count(*) FROM agent_model_calls c WHERE c.runId=r.id) attempts
    FROM chat_runs r JOIN chat_messages m ON m.id=r.sourceId LEFT JOIN agent_runs a ON a.runId=r.id WHERE r.sourceId=?`)
  const rows = batch.map(({ source, replyTo, row }) => {
    if (source) {
      const runs = records.all(source)
      Object.assign(row, runs[0])
      row.valid = !!row.valid && replyTo === source && runs.length === 1 && row.persisted === 'sent' && row.attempts === 1
    }
    if (!row.valid) io.problem('mock task ' + (row.status ?? row.error ?? 'timeout'))
    return row
  })
  const verified = rows.filter(r => r.valid).length
  const summary = { submitted: n, accepted: batch.filter(t => t.source).length, verified,
    maxQueued, maxRunning, polls, tasksPerSec: ms(verified * 1000 / resources.elapsedMs), ...usage(db, last) }
  for (const key of ['acceptMs', 'queueMs', 'modelTtftMs', 'agentTtftMs', 'visibleMs', 'deliveredMs']) {
    summary[key] = distribution(rows.map(r => r[key]))
  }
  emit('tasks-' + n, summary, { rows, resources })
}

async function cancellation(io) {
  const { db, api, users: [user] } = io
  const { id } = await api('conversations', user, { kind: 'topic', title: 'Stop' })
  const route = 'conversations/' + id + '/messages'
  const last = lastCall(db)
  const draft = { text: 'Long reply '.repeat(12), clientMessageId: randomUUID() }
  const source = await api(route, user, draft)
  const repeat = await api(route, user, draft)
  const [, reply] = await api(route, user)
  for (let i = 0; i < 300 && lastCall(db) === last; i++) await wait(10)
  const beforeStop = usage(db, last)
  const stopped = await api('runs/' + reply.runId + '/stop', user, {})
  const beforeRetry = usage(db, last)
  const retryRequest = { clientRequestId: randomUUID() }
  const retry = () => api('runs/' + reply.runId + '/retry', user, retryRequest)
  const first = await retry()
  const second = await retry()
  let history
  for (let i = 0; i < 200; i++) {
    await wait(100)
    history = await api(route, user)
    if (history.at(-1).status !== 'streaming') break
  }
  const duplicate = source.id !== repeat.id || first.id !== second.id || history.length !== 3
  const final = history.at(-1).status
  const errorCode = db.prepare("SELECT json_extract(progress,'$.errorCode') code FROM agent_runs WHERE runId=?")
    .get(first.runId)?.code
  if (duplicate || stopped.status !== 'stopped' || final !== 'sent') io.problem('cancel or retry')
  emit('stop-retry', { stopped: stopped.status, final, errorCode, duplicate, messages: history.length, ...usage(db, last) },
    { beforeStop, beforeRetry })
}

export async function agents(io) {
  for (const n of [10, 30, 100]) await tasks(io, n)
  await cancellation(io)
}
