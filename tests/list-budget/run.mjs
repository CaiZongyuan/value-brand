import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const [image, cpu, label, mode = 'idle', rounds = '3', product = 'vivian'] = process.argv.slice(2)
assert(image && !image.startsWith('-') && /^\d+$/.test(cpu) && /^[a-z0-9-]+$/.test(label ?? ''),
  'node tests/list-budget/run.mjs IMAGE CPU LABEL [idle|smoke|write|hono] [ROUNDS] [vivian|blank]')
assert(['idle', 'smoke', 'write', 'hono'].includes(mode) && ['vivian', 'blank'].includes(product))
assert(/^[1-9]\d?$/.test(rounds))
const opts = { windowsHide: true, timeout: 420_000, maxBuffer: 8_000_000, encoding: 'utf8' }
const docker = (...args) => execFileSync('docker', args, opts).trim()
const imageId = docker('image', 'inspect', '--format', '{{.Id}}', image)
const engine = docker('info', '--format', '{{.ServerVersion}} {{.OSType}} {{.Architecture}}')
const output = join(import.meta.dirname, label)
mkdirSync(output, { recursive: true })
const containers = new Set()

function cleanup() {
  if (containers.size) docker('rm', '-fv', ...containers)
  containers.clear()
}
process.on('SIGINT', () => { cleanup(); process.exit(130) })
process.on('SIGTERM', () => { cleanup(); process.exit(143) })

function create(count) {
  const command = mode === 'hono' ? 'node --import tsx /tmp/budget/write.mjs hono' : 'value-brand-control --instance'
  const id = docker('create', '--pull=never', '--network=none', '--no-healthcheck', '--volume=/data',
    '--cpuset-cpus=' + cpu, '--memory=4g', '--label=list-budget=' + label, '-e', 'NODE_ENV=development',
    '-e', 'MODEL_GATEWAY=mock', '-e', 'VALUE_BRAND_PRODUCT=' + product, '-e', 'FILE_STORAGE=local',
    imageId, 'sh', '-ec', 'node --import tsx /tmp/budget/seed.mjs "$1"\nexec ' + command, 'seed', String(count))
  assert.match(id, /^[a-f0-9]{64}$/)
  containers.add(id)
  docker('cp', join(import.meta.dirname, 'container'), id + ':/tmp/budget')
  if (mode !== 'hono') docker('start', id)
  return id
}

async function measure(id, count) {
  const script = mode === 'write' ? 'write.mjs' : 'idle.mjs'
  const args = mode === 'hono' ? ['start', '-a', id] : ['exec', id, 'node', '/tmp/budget/' + script,
    String(count), mode === 'smoke' ? '1' : '60']
  const { stdout } = await promisify(execFile)('docker', args, opts)
  return JSON.parse(stdout)
}

for (let round = 1; round <= Number(rounds); round++) {
  const path = join(output, [product, mode, round].join('-') + '.json')
  assert(!existsSync(path), 'Choose a fresh label to preserve previous results')
  const order = mode === 'write' || mode === 'hono' ? [1000] : round % 2 ? [0, 1000] : [1000, 0]
  console.log(new Date().toISOString(), mode, product, round, order)
  try {
    const ids = order.map(create)
    const results = await Promise.all(ids.map((id, i) => measure(id, order[i])))
    const data = { imageId, engine, cpu, product, mode, round, order, results }
    writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx' })
    console.log('saved', path)
  } finally {
    cleanup()
  }
}
