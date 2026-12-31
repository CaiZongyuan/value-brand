// node tests/benchmark/report.mjs [history-directory candidate-directory [output.jsonl.gz]]
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

const [before, after, archive] = process.argv.slice(2)
const readRuns = (path, series) => readdirSync(path).filter(f => f.endsWith('.json')).sort().map(file => ({
  series, file, ...JSON.parse(readFileSync(join(path, file), 'utf8')),
}))
const runs = before === '--small' ? readRuns(after, 'small')
  : before === '--paired' ? readRuns(after, 'paired').map(run => ({ ...run, series: run.file.split('-')[0] }))
  : before && after ? [...readRuns(before, 'history'), ...readRuns(after, 'candidate')]
  : gunzipSync(readFileSync(before ?? join(import.meta.dirname, 'samples.jsonl.gz'))).toString().trim().split('\n').map(line => JSON.parse(line))
const mib = 1024 * 1024
const sum = values => values.reduce((a, b) => a + b, 0)
const mean = values => sum(values) / values.length
const sorted = values => [...values].sort((a, b) => a - b)
function quantile(values, p) { return sorted(values)[Math.ceil(values.length * p) - 1] }
function span(values) {
  const rows = sorted(values)
  if (!rows.length) return []
  return [rows[Math.floor(rows.length / 2)], rows[0], rows.at(-1)].map(n => Number(n.toFixed(3)))
}
function metrics(run) {
  const { readings } = run
  const result = { startToSeedMs: run.startToSeedMs }
  const total = (row, key) => sum(row.components.map(c => c[key]))
  for (const [stage, rows] of Map.groupBy(readings, r => r.stage)) {
    result[stage + 'MiB'] = mean(rows.map(row => total(row, 'working'))) / mib
    result[stage + 'CurrentMiB'] = mean(rows.map(row => total(row, 'current'))) / mib
    if (rows.length > 1) {
      result[stage + 'CpuPct'] = (total(rows.at(-1), 'cpuUs') - total(rows[0], 'cpuUs')) /
        (rows.at(-1).time - rows[0].time) / 10
    }
  }
  const cool = readings.filter(r => r.stage.startsWith('idle+'))
  if (cool.length > 1) result.cooledCpuPct = (total(cool.at(-1), 'cpuUs') - total(cool[0], 'cpuUs')) / (cool.at(-1).time - cool[0].time) / 10
  result.sampledMaxMiB = Math.max(...readings.map(row => total(row, 'working'))) / mib
  result.oomKills = Math.max(...readings.map(row => total(row, 'oomKills')))
  result.swapMiB = Math.max(...readings.map(row => total(row, 'swap'))) / mib
  for (const {label, samples, ms} of run.phases) {
    const ok = samples.filter(row => row[4] === 'ok')
    result[label + '.n'] = samples.length
    result[label + '.errors'] = samples.length - ok.length
    result[label + '.rps'] = ok.length * 1000 / ms
    result[label + '.bytes'] = sum(samples.map(row => row[3]))
    result[label + '.queueP95'] = quantile(samples.map(row => row[2]), .95)
    for (const [key, rows] of [['all', ok], ...Map.groupBy(ok, row => row[0])]) {
      const times = rows.map(row => row[1])
      for (const p of [50, 95, 99]) result[label + '.' + key + '.p' + p] = quantile(times, p / 100)
    }
  }
  return result
}
if (archive) {
  for (const run of runs) {
    const end = Number(run.cooldown) === 0 ? 'end' : 'idle+1800'
    assert.ok(!run.error && run.phases.length === 6 && run.readings.at(-1).stage === end, run.file)
    assert.ok(!/password|authorization|example.test|bootstrap.json/i.test(JSON.stringify(run)))
  }
  writeFileSync(archive, gzipSync(runs.map(r => JSON.stringify(r)).join('\n') + '\n'), {flag:'wx'})
}
const groups = Map.groupBy(runs, run => [run.template, run.series, run.group].join('/'))
const report = {}
for (const [label, trials] of groups) {
  const rows = trials.filter(t => t.phases.length).map(metrics)
  const keys = new Set(rows.flatMap(row => Object.keys(row)))
  report[label] = { trials: rows.length }
  for (const key of keys) report[label][key] = span(rows.map(row => row[key]).filter(Number.isFinite))
}
console.log(JSON.stringify(report, null, 2))
