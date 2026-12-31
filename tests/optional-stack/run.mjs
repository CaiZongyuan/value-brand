import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const [appImage = 'fioly:audit4-1425eb4', rounds = '3', seconds = '300', templates = 'both', output,
  firstRound = '1', only = 'all'] = process.argv.slice(2)
assert.match(rounds, /^[1-9]\d*$/)
assert.match(seconds, /^[1-9]\d*$/)
assert.match(firstRound, /^[1-9]\d*$/)
assert.ok(['all', 'D', 'new-api', 'rustfs'].includes(only))
assert.ok(['community', 'empty', 'both'].includes(templates))
const images = { app: appImage, 'new-api': 'calciumion/new-api:v1.0.0-rc.53', rustfs: 'rustfs/rustfs:1.1.0' }
const driver = readFileSync(new URL('driver.mjs', import.meta.url), 'utf8')
const secret = () => randomBytes(32).toString('hex')
const origin = 'https://fioly-bench.example.test'
const execute = promisify(execFile)
async function docker(args, env = {}, input) {
  const task = execute('docker', args, { windowsHide: true, timeout: (Number(seconds) + 100) * 1000,
    env: { ...process.env, ...env }, encoding: 'utf8' })
  task.child.stdin.end(input)
  try { return (await task).stdout.trim() } catch (error) {
    // Never print the stdin payload, app environment or setup response.
    throw new Error(args[0] + ' failed: ' + error.stderr?.slice(-360))
  }
}

const print = row => {
  const line = JSON.stringify(row, (_, value) => typeof value === 'number' ? +value.toFixed(5) : value)
  if (output) appendFileSync(output, line + '\n')
  console.log(line)
}

// After the timed interval, check what a copy of the application volume would contain.
async function storageEvidence(ids, mode) {
  const input = `
    import { DatabaseSync } from 'node:sqlite'
    import { existsSync, statSync } from 'node:fs'
    const db = new DatabaseSync('/data/app.sqlite', { readOnly: true })
    const file = db.prepare('SELECT id, storage, length(data) AS blob FROM files_attachments').get()
    const path = '/data/files/' + file.id
    const local = existsSync(path) ? statSync(path).size : 0
    const grants = process.env.MODEL_GATEWAY === 'new-api'
      ? db.prepare("SELECT count(*) AS n FROM new_api_operations WHERE phase='done' AND request_id IS NOT NULL").get().n : 0
    db.close()
    console.log(JSON.stringify({ storage: file.storage.split(':')[0], blob: file.blob, local, grants }))
  `
  const evidence = JSON.parse(await docker(['exec', '-i', ids.app, 'node', '--input-type=module', '-'], {}, input))
  const remote = mode === 'rustfs'
  assert.deepEqual(evidence, { storage: remote ? 's3' : 'local', blob: 0, local: remote ? 0 : 65536,
    grants: mode === 'new-api' ? 1 : 0 })
  if (mode === 'new-api') await docker(['exec', ids[mode], 'sh', '-ec', 'test -s /data/new-api.db'])
  return evidence
}

async function trial(round, template, mode, cpu, idleAt) {
  const network = 'fioly-e-' + secret().slice(0, 12)
  const ids = {}
  const accounts = ['user', 'user', 'admin'].map((role, i) => ({ role, name: 'Test' + i,
    email: 'test' + i + '@example.test', password: secret() }))
  const credentials = mode === 'rustfs' ? { accessKeyId: secret().slice(0, 20), secretAccessKey: secret().slice(0, 40) } : null
  const label = 'fioly.optional-stack=' + network
  const common = ['--network', network, '--label', label, '--pull', 'never', '--log-driver', 'none']
  async function launch(name, limit, env, ...command) {
    const memory = limit + 'm'
    const id = await docker(['run', '-d', '--init', ...common, '--cpuset-cpus', String(cpu),
      '--memory', memory, '--memory-swap', memory, '--name', network + '-' + name, '--network-alias', name,
      '--mount', 'type=volume,target=/data', ...Object.keys(env).flatMap(key => ['-e', key]), images[name], ...command], env)
    assert.match(id, /^[a-f0-9]{64}$/)
    ids[name] = id
  }
  async function drive(extra) {
    const payload = { mode, credentials, ...extra }
    const input = 'const config = ' + JSON.stringify(payload) + '\n' + driver
    const args = ['run', '--rm', '-i', ...common, '--name', network + '-driver', '--cpuset-cpus', '19',
      '--memory', '128m', '--memory-swap', '128m', '--cgroupns', 'host', appImage, 'node', '--input-type=module', '-']
    return JSON.parse(await docker(args, {}, input))
  }

  await docker(['network', 'create', '--internal', network])
  try {
    const started = Date.now()
    if (mode === 'new-api') await launch(mode, 192, { SQLITE_PATH: '/data/new-api.db', SESSION_SECRET: secret(),
      ERROR_LOG_ENABLED: 'false', DEBUG: 'false', PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'false' }, '--log-dir=')
    if (credentials) await launch(mode, 320, { RUSTFS_ACCESS_KEY: credentials.accessKeyId,
      RUSTFS_SECRET_KEY: credentials.secretAccessKey, RUSTFS_CONSOLE_ENABLE: 'false' })
    const optional = mode === 'D' ? {} : await drive({ password: secret() })
    const appStart = Date.now()
    await launch('app', 384, { MODULES: template, FILE_STORAGE: 'local', MODEL_GATEWAY: 'mock',
      BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(), AUTH_BOOTSTRAP_FILE: '/tmp/users.json',
      FIXTURES: JSON.stringify(accounts), ...(mode === 'new-api' && { NEW_API_ENCRYPTION_KEY: secret() }), ...optional },
    'sh', '-ec', 'umask 077; echo "$FIXTURES" > /tmp/users.json; unset FIXTURES; exec value-brand-control --instance')
    const result = await drive({ ids, accounts, origin, template, started, idleAt, seconds: Number(seconds) })
    const row = { round, template, mode, cpuId: cpu, setupMs: appStart - started, ...result }
    try {
      row.evidence = await storageEvidence(ids, mode)
    } finally {
      print(row)
    }
  } finally {
    // Also cover containers whose CLI timed out before returning their ID.
    const owned = await docker(['ps', '-aq', '--no-trunc', '--filter', 'label=' + label])
    if (owned) await docker(['rm', '-fv', ...owned.split(/\r?\n/)])
    await docker(['network', 'rm', network])
  }
}

const digests = await docker(['image', 'inspect', '--format', '{{.Id}}', ...Object.values(images)])
print({ images, digests: digests.split(/\r?\n/), rounds, seconds, templates, firstRound, only, startedAt: new Date() })
for (let round = Number(firstRound); round < Number(firstRound) + Number(rounds); round++) {
  const modes = ['D', 'new-api', 'rustfs']
  const selected = templates === 'both' ? ['community', 'empty'] : [templates]
  if (round % 2 === 0) selected.reverse()
  const idleAt = Date.now() + (selected.length === 2 ? 35000 : 0)
  const results = await Promise.allSettled(selected.flatMap((template, index) => modes.map(async (mode, i) => {
    // Stagger template starts. Both idle windows share a core only with their matching mode.
    if (only !== 'all' && mode !== only) return
    if (index) await wait(12500)
    try {
      await trial(round, template, mode, 16 + (round - 1 + i) % 3, idleAt)
    } catch (err) {
      console.error({ round, template, mode }, err.message)
      throw err
    }
  })))
  if (results.some(r => r.status === 'rejected')) process.exitCode = 1
}
