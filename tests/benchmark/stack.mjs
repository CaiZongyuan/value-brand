// node tests/benchmark/stack.mjs A community fioly:old .cache/a1.json 0 [steady seconds] [cooldown seconds]
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const [group, template, image, output, slot = '0', seconds = '300', cooldown = '1800'] = process.argv.slice(2)
const tls = process.argv.includes('--tls')
const small = process.argv.includes('--small')
if (small) assert.ok(group === 'D' && !tls, 'The 512 MiB profile is for the default direct HTTP stack')
assert.ok(['A','B','C','D','E'].includes(group) && ['community','blank'].includes(template))
assert.ok(image && output && /^[0-2]$/.test(slot))
assert.ok(Number.isInteger(Number(seconds)) && Number(seconds) > 0 && Number(cooldown) >= 0)
const run = promisify(execFile)
async function docker(args, env = {}) {
  const result = await run('docker', args, { windowsHide: true, timeout: (Number(seconds) + 160) * 1000,
    env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 })
  return result.stdout.trim()
}
const legacy = ['A','B','E'].includes(group)
const origin = 'https://fioly-bench.example.test'
const realtime = 'centrifugo/centrifugo:v6.10.6'
const driver = 'node:24-bookworm-slim'
const proxy = 'caddy:2-alpine'
const secret = () => randomBytes(32).toString('hex')
const name = 'fioly-audit-' + secret().slice(0, 12)
const base = Number(slot) * 4
const cpus = small ? String(16 + Number(slot)) : base + '-' + (base + 3)
const driverCpu = small ? '19' : String(12 + Number(slot))
const data = { group, template, cpus, driverCpu, seconds, cooldown, tls, small, images: {}, readings: [], phases: [] }
for (const ref of [image, driver, ...(legacy ? [realtime] : []), ...(tls ? [proxy] : [])]) {
  data.images[ref] = await docker(['image','inspect',ref,'--format','{{.Id}}'])
}
mkdirSync('.cache', {recursive: true})
const temp = mkdtempSync(resolve('.cache', name))
const rootCA = resolve(temp, 'root.crt')
const accountFile = resolve(temp, 'accounts.json')
const probe = resolve(temp, 'probe.sh')
const mount = (from, to) => ['--mount','type=bind,source=' + resolve(from) + ',target=' + to + ',readonly']
const bootstrap = mount(accountFile, '/bootstrap.json')
const parts = []
const network = ['--network',name,'--pull','never']
async function launch(part, memory, env, args) {
  const id = await docker(['run','-d','--init','--name',name + '-' + part,'--network-alias',part,...network,
    '--cpuset-cpus',cpus,'--memory',memory,...mount(probe,'/probe.sh'),
    ...Object.keys(env).flatMap(k => ['--env',k]), ...args], env)
  assert.match(id, /^[a-f0-9]{64}$/)
  parts.push({ part, id })
  return id
}

async function startProxy() {
  const config = resolve(temp, 'Caddyfile')
  writeFileSync(config, 'fioly-bench.example.test {\n  tls internal\n  reverse_proxy app:4310\n}\n')
  const id = await launch('proxy', '256m', {}, ['--network-alias','fioly-bench.example.test',
    ...mount(config,'/etc/caddy/Caddyfile'), proxy])
  for (let i = 0; i < 20; i++) {
    try {
      await docker(['cp', id + ':/data/caddy/pki/authorities/local/root.crt', rootCA])
      return
    } catch { await sleep(250) }
  }
  throw Error('Caddy did not create its private test CA')
}
async function sample(stage) {
  const components = await Promise.all(parts.map(async ({part, id}) => {
    const raw = await docker(['exec',id,'sh','/probe.sh'])
    const rows = raw.split(/\r?\n/)
    const [current, peak, swap, inactive, oomKills, cpuUs] = rows.splice(0, 6).map(Number)
    assert.ok(current > 0 && cpuUs >= 0)
    return { part, current, working: current - inactive, peak, swap, oomKills, cpuUs, rssPssKiB: rows }
  }))
  data.readings.push({ stage, time: Date.now(), components })
}
async function drive(phase) {
  const result = await docker(['run','--rm',...network,'--cpuset-cpus',driverCpu,...bootstrap,
    ...(tls ? [...mount(rootCA, '/ca.crt'), '--env', 'NODE_EXTRA_CA_CERTS=/ca.crt'] : []),
    ...mount(resolve(import.meta.dirname,'load.mjs'),'/load.mjs'),driver,'node','/load.mjs',phase,group,template,seconds])
  return result.split(/\r?\n/).map(line => JSON.parse(line))
}
function record() { writeFileSync(output, JSON.stringify(data) + '\n') }
async function trial() {
  const accounts = ['user','user','admin'].map((role,i) => ({ role, email: 'test' + i + '@example.test',
    password: secret(), name: 'Test' + i }))
  writeFileSync(accountFile, JSON.stringify(accounts), { flag: 'wx', mode: 0o600 })
  writeFileSync(probe, readFileSync(resolve(import.meta.dirname,'probe.sh'), 'utf8').replaceAll('\r',''))
  const sig = secret()
  const key = secret()
  if (legacy) await launch('realtime','512m',{
    CENTRIFUGO_CLIENT_ALLOWED_ORIGINS: origin, CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY: sig,
    CENTRIFUGO_HTTP_API_KEY: key, CENTRIFUGO_HEALTH_ENABLED: 'true',
  },[...mount('infra/centrifugo/config.json','/centrifugo/config.json'),realtime,'centrifugo','-c','/centrifugo/config.json'])
  const memory = small ? 512 : 4096 - (legacy ? 512 : 0) - (tls ? 256 : 0)
  await launch('app',memory + 'm',{
    NODE_ENV:'production', MODULES: template === 'blank' ? 'empty' : 'community', FILE_STORAGE:'local', MODEL_GATEWAY:'mock',
    AUTH_BOOTSTRAP_FILE:'/bootstrap.json', BETTER_AUTH_URL:origin, BETTER_AUTH_SECRET:secret(),
    ...(legacy && { CENTRIFUGO_API_URL:'http://realtime:8000', CENTRIFUGO_TOKEN_SECRET:sig, CENTRIFUGO_API_KEY:key }),
    ...(group !== 'A' && { VALUE_BRAND_SPACE_WRITER: ['B','C'].includes(group) ? 'hono' : 'rust' }),
  },[...bootstrap,'--mount','type=volume,target=/data',image])
  if (tls) await startProxy()
  await drive('seed')
  data.startToSeedMs = Date.now() - data.start
  await sample('seed')
  await sleep(8000)
  for (let i = 0; i < 5; i++) {
    await sample('idle')
    await sleep(2000)
  }
  record()
  let finished = false
  const load = drive('load').then(rows => { data.phases = rows }, error => { data.error = error.stderr || error.message })
    .finally(() => { finished = true })
  const started = Date.now()
  while (!finished) {
    await sample(Date.now() - started < Number(seconds) * 1000 ? 'steady' : 'burst')
    await sleep(Number(seconds) > 30 && Date.now() - started < Number(seconds) * 1000 ? 15000 : 1200)
  }
  await load
  await sample('end')
  record()
  if (data.error) throw Error(data.error)
  const stopped = Date.now()
  for (const point of [300,900,1800]) {
    if (point > Number(cooldown)) break
    await sleep(Math.max(0, stopped + point * 1000 - Date.now()))
    await sample('idle+' + point)
    record()
  }
}
let networkId
try {
  const subnet = process.env.BENCH_SUBNET
  networkId = await docker(['network','create','--internal',...(subnet ? ['--subnet',subnet] : []),name])
  data.start = Date.now()
  await trial()
  console.log(output, data.phases.map(p => [p.label, p.samples.length, p.samples.filter(r=>r[4] !== 'ok').length]))
} finally {
  for (const {id} of parts.reverse()) await docker(['rm','-f','-v',id])
  if (networkId) await docker(['network','rm',networkId])
  rmSync(temp, {recursive:true, force:true})
}
