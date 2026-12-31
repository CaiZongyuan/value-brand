// node tests/benchmark-flows/run.mjs --image fioly:platform-bb8a40f --old --rounds 3 --template both
// Docker Desktop / Linux amd64, cgroup v2. All images must be present locally.
// --hold sets idle seconds per SSE level. Each level then sees three writes to the same recipient.
// The JSONL path is printed first. Check every 'complete' row for recorded workload errors.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  image: { type: 'string', default: 'fioly:platform-bb8a40f' },
  old: { type: 'boolean' },
  template: { type: 'string', default: 'community' },
  rounds: { type: 'string', default: '1' },
  hold: { type: 'string', default: '3' },
} })
if (!['both', 'community', 'empty'].includes(values.template) || !/^[1-9]\d*$/.test(values.rounds)
  || !/^\d+$/.test(values.hold)) throw Error('Expected --template community|empty|both, integer --rounds and --hold seconds')

const here = realpathSync(import.meta.dirname)
const secret = () => randomBytes(32).toString('hex')
const name = 'fioly-flows-' + secret().slice(0, 10)
const output = join(here, name + '.jsonl')
const origin = 'https://flows.example.test'
const bind = (path, target) => ['--mount', 'type=bind,source=' + path + ',target=' + target + ',readonly']
const net = ['--pull', 'never', '--network', name]
const server = [...net, '--cpuset-cpus', '16-18', '--init']
const client = [...net, '--cpuset-cpus', '19', '--user', '1000:1000', '--entrypoint', 'node', ...bind(here, '/bench')]

function docker(args, env = {}) {
  return execFileSync('docker', args, {
    env: { ...process.env, ...env }, windowsHide: true, encoding: 'utf8', timeout: 45000,
  }).trim()
}

const images = { D: values.image }
if (values.old) Object.assign(images, { A: 'fioly:audit4-v070', rt: 'centrifugo/centrifugo:v6.10.6' })
const ids = {}
for (const [label, image] of Object.entries(images)) {
  ids[label] = docker(['image', 'inspect', '--format', '{{.Id}}', image])
}
const system = docker(['info', '--format', '{{.OperatingSystem}} {{.KernelVersion}} {{.Architecture}} {{.Driver}} Docker {{.ServerVersion}}'])
const metadata = { images, ids, system, start: new Date(), cpus: { server: '16-18', driver: '19' },
  memoryMiB: 4096, volume: 'fresh anonymous', model: 'mock', holdSeconds: Number(values.hold) }
writeFileSync(output, JSON.stringify(metadata) + '\n', { flag: 'wx' })
console.log(output)

let interrupted = false
let active
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true
  active?.kill()
})

async function trial(group, template, round) {
  const containers = []
  function create(args, env = {}) {
    const id = docker(['create', ...Object.keys(env).flatMap(k => ['--env', k]), ...args], env)
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid container ID')
    containers.push(id)
    return id
  }
  const old = group === 'A'
  const signature = secret()
  const key = secret()
  const image = ids[group]
  try {
    const app = create([...server, '--network-alias', 'app', '--memory', old ? '3584m' : '4096m',
      '--mount', 'type=volume,target=/data', image], {
      NODE_ENV: 'production', MODULES: template, FILE_STORAGE: 'local', MODEL_GATEWAY: 'mock',
      BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(), AUTH_BOOTSTRAP_FILE: '/data/accounts.json',
      ...(old && { CENTRIFUGO_API_URL: 'http://realtime:8000', CENTRIFUGO_TOKEN_SECRET: signature, CENTRIFUGO_API_KEY: key }),
    })
    docker(['run', '--rm', ...client, '--volumes-from', app, image, '/bench/driver.mjs', 'seed'])
    docker(['start', app])
    // Only this trial's containers share a PID namespace. The driver reads the two services' own cgroups.
    const pid = ['--pid', 'container:' + app]
    if (old) {
      const rt = create([...server, ...pid, '--user', '1000:1000', '--network-alias', 'realtime', '--memory', '512m',
        ...bind(join(here, '../../infra/centrifugo/config.json'), '/centrifugo/config.json'), ids.rt,
        'centrifugo', '-c', '/centrifugo/config.json'], {
        CENTRIFUGO_CLIENT_ALLOWED_ORIGINS: origin, CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY: signature,
        CENTRIFUGO_HTTP_API_KEY: key, CENTRIFUGO_HEALTH_ENABLED: 'true',
      })
      docker(['start', rt])
    }
    const driver = create([...client, ...pid, '--volumes-from', app + ':ro', image,
      '/bench/driver.mjs', group, template, values.hold, origin])
    active = spawn('docker', ['start', '-a', driver], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    const done = new Promise((resolve, reject) => {
      active.on('error', reject)
      active.on('close', resolve)
    })
    let complete = false
    for await (const line of createInterface({ input: active.stdout })) {
      const row = JSON.parse(line)
      appendFileSync(output, JSON.stringify({ group, template, round, ...row }) + '\n')
      console.log(group, template, round, row.phase, JSON.stringify(row.summary))
      complete = row.phase === 'complete'
    }
    if (await done !== 0 || !complete) throw Error('Driver stopped before completion')
  } finally {
    active = undefined
    for (const id of containers.reverse()) {
      try { docker(['rm', '-f', '-v', id]) } catch { process.exitCode = 1 }
    }
  }
}

const network = docker(['network', 'create', '--internal', name])
try {
  const templates = values.template === 'both' ? ['community', 'empty'] : [values.template]
  for (let round = 1; round <= Number(values.rounds); round++) {
    for (const template of templates) {
      const groups = values.old ? (round % 2 ? ['D', 'A'] : ['A', 'D']) : ['D']
      for (const group of groups) {
        if (interrupted) throw Error('Interrupted')
        await trial(group, template, round)
      }
    }
  }
} finally {
  docker(['network', 'rm', network])
}
