import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const [label, product = 'vivian'] = process.argv.slice(2)
assert(/^[a-z0-9-]+$/.test(label ?? '') && ['vivian', 'blank'].includes(product),
  'node tests/list-budget/report.mjs LABEL [vivian|blank]')
const dir = join(import.meta.dirname, label)
const files = readdirSync(dir).filter(name => name.startsWith(product + '-') && name.endsWith('.json'))
assert(files.length > 0, 'No results')
const mib = 1024 ** 2
const sum = values => values.reduce((total, value) => total + value, 0)
const mean = values => sum(values) / values.length
const percentile = (data, q) => data.toSorted((a, b) => a - b)[Math.ceil(data.length * q) - 1]
const format = data => JSON.stringify(data, (_, value) => typeof value === 'number' ? Number(value.toFixed(5)) : value)

function idle({ before, after, samples, environment }, expected) {
  assert.equal(samples.length, 61)
  const first = samples[0]
  const last = samples.at(-1)
  const ms = last.ms - first.ms
  assert(ms >= 300000 && ms < 305000, 'Invalid observation period')
  const services = Object.keys(first.services)
  const rss = name => mean(samples.slice(1).map(row => row.services[name].rssKiB)) / 1024
  const ticks = sum(services.map(name => last.services[name].ticks - first.services[name].ticks))
  return {
    valid: isDeepStrictEqual(before, after) && after.users === 3 && after.journal === 'wal'
      && ['lists', 'members', 'future', 'templates'].every(key => after[key] === expected)
      && ['models', 'messages', 'changes', 'edits', 'outbox'].every(key => after[key] === 0),
    rssMiB: sum(services.map(rss)), rustNodeMiB: rss('rust') + rss('node'),
    corePct: ticks * 100000 / (environment.ticksPerSecond * ms),
    diskMiB: last.files.total / mib, allocatedMiB: last.files.allocated / mib,
  }
}

function pair({ order, results }) {
  const empty = idle(results[order.indexOf(0)], 0)
  const full = idle(results[order.indexOf(1000)], 1000)
  const delta = { rssMiB: full.rssMiB - empty.rssMiB, rustNodeMiB: full.rustNodeMiB - empty.rustNodeMiB,
    corePp: full.corePct - empty.corePct, diskMiB: full.diskMiB - empty.diskMiB,
    allocatedMiB: full.allocatedMiB - empty.allocatedMiB }
  return { valid: empty.valid && full.valid, emptyMiB: empty.rssMiB, fullMiB: full.rssMiB,
    emptyPct: empty.corePct, fullPct: full.corePct, ...delta,
    within: delta.rssMiB <= 8 && delta.corePp <= 0.5 && delta.diskMiB <= 8 }
}

function verify(r, control) {
  const { initial, before, after, final } = r
  const version = r.warmup + r.attempts + 1
  return r.warmup === 80 && r.attempts === 1000 && r.samples.length === r.attempts && r.errors.length === 0
    && r.samples.every(row => row[0] === 200 && row.length === r.columns.length && row.every(Number.isFinite))
    && initial.version === 1 && before.version === r.warmup + 1 && before.checked === 0
    && r.replayStatus === 200 && r.replayVersion === version && final.outbox === (control ? 3 : 0)
    && [after, final].every(state => state.version === version && state.checked === 0 && state.otherEdited === 0
      && state.models === 0 && state.messages === 0 && state.edits === 64 && state.receipts.versions === 64
      && state.receipts.first === version - 64 && state.receipts.last === version - 1
      && state.changes === 192 && state.changesByMember.length === 3
      && state.changesByMember.every(member => member.kept === 64 && member.seq === version - 1)
      && state.future === 1000 && state.lists === 1000 && state.members === 1000 && state.templates === 1000)
}

function writes(r, control) {
  const { samples, startCpu, endCpu, diskChanges, ticksPerSecond } = r
  const count = samples.length
  const errors = r.errors.filter(error => error.version > r.warmup)
  const column = name => samples.map(row => row[r.columns.indexOf(name)] / 1000)
  const latency = column('requestUs')
  const sizes = diskChanges.filter(change => change.index <= r.attempts).map(change => change.files)
  const peak = Math.max(...sizes.map(files => files.total))
  const peakMiB = (peak - sizes[0].total) / mib
  const summary = {
    valid: verify(r, control), count, warmupErrors: r.errors.length - errors.length, errors: errors.length,
    unsent: r.attempts - count, timeouts: errors.filter(error => error.failure === 'timeout').length,
    rps: (count - errors.length) * 1e6 / r.elapsed,
    p50: percentile(latency, 0.5), p95: percentile(latency, 0.95), p99: percentile(latency, 0.99),
    gapP95: percentile(column('gapUs'), 0.95), walPeakMiB: Math.max(...sizes.map(files => files.wal)) / mib,
    peakMiB, sinceColdMiB: (peak - r.coldFiles.total) / mib, diskWithin: peakMiB <= 16,
  }
  if (control) {
    const txCpuMs = mean(column('transactionCpuUs'))
    const transactions = column('transactionUs')
    const txP95 = percentile(transactions, 0.95)
    return { ...summary, txCpuMs, txP50: percentile(transactions, 0.5), txP95,
      txP99: percentile(transactions, 0.99), txWithin: txCpuMs <= 1 && txP95 <= 5 }
  }
  const cpuMs = name => {
    assert.equal(startCpu[name].start, endCpu[name].start, name + ' restarted')
    return (endCpu[name].ticks - startCpu[name].ticks) * 1000 / ticksPerSecond / count
  }
  return { ...summary, rustCpuMs: cpuMs('rust'), serviceCpuMs: sum(Object.keys(startCpu).map(cpuMs)),
    txCpuMs: null, txP95: null, txWithin: null }
}

let context
const rounds = new Map()
for (const file of files.sort()) {
  const run = JSON.parse(readFileSync(join(dir, file), 'utf8'))
  if (run.mode === 'smoke') continue
  const settings = [run.imageId, run.engine, run.cpu, run.product]
  context ??= settings
  assert.deepEqual(settings, context, 'Mixed images or resource settings')
  const result = run.mode === 'idle' ? pair(run) : writes(run.results[0], run.mode === 'hono')
  console.log(file, format(result))
  if (!rounds.has(run.mode)) rounds.set(run.mode, [])
  rounds.get(run.mode).push(result)
  if (!result.valid || result.within === false || result.diskWithin === false || result.txWithin === false) {
    process.exitCode = 1
  }
}
assert(rounds.size, 'Smoke runs are excluded from the budget')
for (const [mode, rows] of rounds) {
  const range = {}
  for (const key of Object.keys(rows[0])) {
    const values = rows.map(row => row[key]).sort((a, b) => a - b)
    if (!values.every(Number.isFinite)) continue
    const mid = Math.floor(values.length / 2)
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
    range[key] = [values[0], median, values.at(-1)]
  }
  console.log(mode, 'min/median/max', format(range))
}
