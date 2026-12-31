import assert from 'node:assert/strict'
import { cpus, release } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { disk, inventory, processes, ready, ticksPerSecond } from './metrics.mjs'

const count = Number(process.argv[2])
const intervals = Number(process.argv[3])
await ready()
const before = inventory()
for (const key of ['lists', 'members', 'future', 'templates']) assert.equal(before[key], count, key)
assert.equal(before.users, 3)
assert.equal(before.journal, 'wal')
await sleep(10_000)
const samples = []
const start = performance.now()
for (let i = 0; i <= intervals; i++) {
  while (performance.now() < start + i * 5000) await sleep(start + i * 5000 - performance.now())
  const ms = Math.round(performance.now() - start)
  const services = processes()
  if (i) {
    assert.deepEqual(Object.keys(services), Object.keys(samples[0].services))
    for (const name of Object.keys(services)) {
      assert.equal(services[name].start, samples[0].services[name].start, name + ' restarted')
    }
  }
  samples.push({ ms, services, files: disk() })
}
const after = inventory()
const environment = { cpu: cpus()[0].model, kernel: release(), node: process.version,
  sqlite: process.versions.sqlite, ticksPerSecond }
console.log(JSON.stringify({ environment, before, after, samples }))
