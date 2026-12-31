import { readdirSync, readFileSync, statSync } from 'node:fs'

export const now = () => performance.now()
export const ms = n => Math.round(n * 1000) / 1000
export function distribution(raw) {
  const values = raw.filter(Number.isFinite).sort((a, b) => a - b)
  const at = p => values[Math.ceil(values.length * p) - 1]
  return { n: values.length, p50: at(.50), p95: at(.95), p99: at(.99), max: values.at(-1) }
}
export const traffic = {}
// Body bytes since the previous row (including setup). Resource windows are explicit start/end pairs.
export function emit(phase, summary, data = {}) {
  console.log(JSON.stringify({ phase, summary, ...data, traffic }))
  for (const key of Object.keys(traffic)) delete traffic[key]
}

const read = path => readFileSync(path, 'utf8').trim()
const table = path => Object.fromEntries(read(path).split('\n').map(line => line.split(/\s+/)))
const size = path => statSync(path, { throwIfNoEntry: false })?.size ?? 0
function processes() {
  const parts = {}
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
    const dir = '/proc/' + pid
    const comm = read(dir + '/comm')
    if (comm === 'docker-init') continue
    const group = dir + '/root/sys/fs/cgroup/'
    if (read(group + 'cpuset.cpus.effective') !== '16-18') throw Error('Unexpected service cpuset')
    const name = { 'value-brand-con': 'axum', MainThread: 'node' }[comm] ?? comm
    parts[name] = { dir, group }
  }
  return parts
}
function snapshot(parts, detailed = false) {
  const snapshot = { at: ms(now()), db: size('/data/app.sqlite'), wal: size('/data/app.sqlite-wal'),
    shm: size('/data/app.sqlite-shm'), processes: {}, services: {} }
  for (const [comm, { dir, group }] of Object.entries(parts)) {
    const status = table(dir + '/status')
    snapshot.processes[comm] = { rssKiB: Number(status['VmRSS:']), fds: readdirSync(dir + '/fd').length }
    if (detailed) snapshot.processes[comm].pssKiB = Number(table(dir + '/smaps_rollup')['Pss:'])
    const service = comm === 'centrifugo' ? 'rt' : 'app'
    if (snapshot.services[service]) continue
    const memory = Number(read(group + 'memory.current'))
    // Read each service cgroup once even when Axum, Node and esbuild share it.
    snapshot.services[service] = { cpuUs: Number(table(group + 'cpu.stat').usage_usec), memory,
      working: memory - Number(table(group + 'memory.stat').inactive_file), peakSinceBoot: Number(read(group + 'memory.peak')),
      swap: Number(read(group + 'memory.swap.current')), oom: Number(table(group + 'memory.events').oom_kill) }
  }
  return snapshot
}

export function monitor() {
  const parts = processes()
  const start = snapshot(parts, true)
  const max = { memory: 0, working: 0, rssKiB: 0, wal: 0, fds: 0 }
  const sum = (entries, key) => Object.values(entries).reduce((n, p) => n + p[key], 0)
  let samples = 0
  function observe(row) {
    samples++
    for (const key of ['memory', 'working']) max[key] = Math.max(max[key], sum(row.services, key))
    for (const key of ['rssKiB', 'fds']) max[key] = Math.max(max[key], sum(row.processes, key))
    max.wal = Math.max(max.wal, row.wal)
  }
  observe(start)
  const timer = setInterval(() => observe(snapshot(parts)), 200).unref()
  return () => {
    clearInterval(timer)
    const end = snapshot(parts, true)
    observe(end)
    const elapsedMs = ms(end.at - start.at)
    const cpuMs = (sum(end.services, 'cpuUs') - sum(start.services, 'cpuUs')) / 1000
    return { start, end, samples, max, elapsedMs, cpuMs, corePercent: ms(100 * cpuMs / elapsedMs) }
  }
}
