// node tests/storage-audit/run.mjs [--record]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const name = 'storage-prototype-' + randomUUID()
const cpus = '15-16'
const node = 'node:24-bookworm-slim'
const postgres = 'postgres:17-bookworm'
const env = { ...process.env, POSTGRES_PASSWORD: randomBytes(32).toString('hex') }
const containers = []
const controls = ['--pull', 'never', '--cpuset-cpus', cpus]

function docker(args, expected = 0) {
  const result = spawnSync('docker', args, { encoding: 'utf8', env, timeout: 90000, cwd: import.meta.dirname })
  if (result.error) throw result.error
  if (result.status !== expected) {
    throw new Error('docker ' + args[0] + ' exited ' + result.status + ', expected ' + expected + '\n' + result.stderr)
  }
  return result.stdout.trim()
}

function launch(suffix, args) {
  const id = docker(['create', ...controls, '--name', name + suffix, '--env', 'POSTGRES_PASSWORD', ...args])
  assert.match(id, /^[0-9a-f]{64}$/)
  containers.push(id)
  docker(['start', id])
  return id
}

async function ready(id) {
  for (let i = 0; i < 50; i++) {
    try {
      docker(['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'prototype'])
      return
    } catch {
      await sleep(250)
    }
  }
  throw new Error('Isolated PostgreSQL did not become ready')
}

function resources(id) {
  const read = file => docker(['exec', id, 'cat', '/sys/fs/cgroup/' + file])
  const cpuUs = Number(read('cpu.stat').match(/^usage_usec (\d+)/m)[1])
  const memory = Number(read('memory.current'))
  const inactive = Number(read('memory.stat').match(/^inactive_file (\d+)/m)[1])
  return { cpuUs, workingKiB: Math.round((memory - inactive) / 1024) }
}

async function run() {
  const imageId = image => docker(['image', 'inspect', image, '--format', '{{.Id}}'])
  const result = { startedAt: new Date().toISOString(), cpus, nodeImage: imageId(node), postgresImage: imageId(postgres) }
  // The installer alone can reach npm. Only its disposable volume is shared with the driver.
  const driver = launch('-driver', ['--network', 'none', '--volume', '/prototype', '--workdir', '/prototype',
    node, 'sleep', 'infinity'])
  docker(['run', '--rm', '--name', name + '-deps', ...controls, '--volumes-from', driver, '--workdir', '/prototype', node,
    'npm', 'install', '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund',
    '--fetch-retries=1', '--fetch-timeout=20000', 'pg@8.16.3'])
  for (const source of ['clients.mjs', 'store.mjs', 'fixture.mjs']) {
    docker(['cp', source, driver + ':/prototype/' + source])
  }
  result.runtime = JSON.parse(docker(['exec', driver, 'node', '-p',
    "JSON.stringify({node:process.version, sqlite:process.versions.sqlite, pg:require('pg/package.json').version})"]))
  for (const engine of ['sqlite', 'postgres']) {
    const phase = (step, expected = 0) => {
      console.error(engine, step)
      const output = docker(['exec', driver, 'node', 'fixture.mjs', engine, step], expected)
      if (expected === 0) return JSON.parse(output)
    }
    let server
    if (engine === 'postgres') {
      server = launch('-db', ['--network', 'container:' + driver, '--env', 'POSTGRES_DB=prototype', postgres])
      await ready(server)
      result.runtime.server = docker(['exec', server, 'postgres', '-V'])
      assert.match(result.runtime.server, /PostgreSQL\) 17\./)
    }
    const prepare = phase('prepare')
    phase('uncommitted', 71)
    phase('unacknowledged', 72)
    const disconnect = phase('disconnect')
    if (server) docker(['stop', server])
    const unavailable = phase('unavailable')
    if (server) {
      docker(['start', server])
      await ready(server)
    }
    const recovery = phase('recover')
    const before = server && resources(server)
    const measurements = phase('measure')
    if (server) {
      const after = resources(server)
      measurements.database = { beforeKiB: before.workingKiB, afterKiB: after.workingKiB,
        cpuMs: (after.cpuUs - before.cpuUs) / 1000 }
    }
    result[engine] = { prepare, disconnect, unavailable, recovery, ...measurements }
  }
  return result
}

console.error('Disposable container prefix:', name)
let report
try {
  report = await run()
} finally {
  const errors = []
  for (const id of containers.reverse()) {
    try { docker(['rm', '-f', '-v', id]) } catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors, 'Scratch cleanup failed')
}
const output = JSON.stringify(report, null, 2) + '\n'
if (process.argv.includes('--record')) writeFileSync(new URL('sample.json', import.meta.url), output)
process.stdout.write(output)
