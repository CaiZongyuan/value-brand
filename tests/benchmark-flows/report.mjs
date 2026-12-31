// node tests/benchmark-flows/report.mjs [run.jsonl|run.jsonl.gz] [--raw]
// Each p95 is calculated within a fresh deployment. Keep its range across rounds.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { distribution, ms } from './metrics.mjs'

const file = process.argv.slice(2).find(arg => arg !== '--raw') ?? join(import.meta.dirname, 'baseline.jsonl.gz')
const bytes = readFileSync(file)
const source = (file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8')
if (process.argv.includes('--raw')) {
  process.stdout.write(source)
  process.exit(0)
}
const [metadata, ...records] = source.trim().split(/\r?\n/).map(line => JSON.parse(line))
console.log(JSON.stringify(metadata))
const phases = Map.groupBy(records, r => [r.group, r.template, r.phase].join('/'))
function range(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid] + sorted[mid - 1]) / 2
  return { median: ms(median), min: ms(sorted[0]), max: ms(sorted.at(-1)) }
}
for (const [phase, runs] of phases) {
  const out = { phase, rebuilds: runs.length }
  for (const run of runs) {
    if (!run.rounds) continue
    // Direct: two sessions of the other user. Family: the two passive sessions while both writers race.
    const views = run.rounds.flatMap((r, i) => r.views.filter((v, j) => v && (run.phase === 'direct' ? j % 2 !== i % 2 : j >= 2)))
    for (const key of ['hintMs', 'ackToHintMs', 'syncAfterHintMs', 'visibleMs']) {
      run.summary['peer_' + key] = distribution(views.map(v => v[key]))
    }
  }
  for (const key of new Set(runs.flatMap(run => Object.keys(run.summary)))) {
    const samples = runs.map(r => r.summary[key])
    if (samples[0]?.n !== undefined) {
      out[key] = { n: samples.reduce((total, sample) => total + sample.n, 0),
        p50: range(samples.map(s => s.p50)), p95: range(samples.map(s => s.p95)), p99: range(samples.map(s => s.p99)) }
    } else {
      out[key] = samples
    }
  }
  if (runs[0].resources) {
    out.cpuMs = range(runs.map(r => r.resources.cpuMs))
    out.sampledPeakWorkingMiB = range(runs.map(r => r.resources.max.working / 1048576))
    out.sampledPeakRssMiB = range(runs.map(r => r.resources.max.rssKiB / 1024))
    out.sampledPeakWalMiB = range(runs.map(r => r.resources.max.wal / 1048576))
  }
  console.log(JSON.stringify(out))
}
