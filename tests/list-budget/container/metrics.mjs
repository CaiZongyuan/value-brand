import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

export const origin = 'http://127.0.0.1:4310'
export const ticksPerSecond = Number(execFileSync('getconf', ['CLK_TCK']))
const read = path => readFileSync(path, 'utf8')

export async function ready() {
  for (let attempt = 0; attempt < 180; attempt++) {
    const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (response?.ok && (await response.json()).assistant) return
    await sleep(250)
  }
  throw new Error('Expected --instance with a live private worker')
}

export function disk() {
  const files = { db: 0, wal: 0, shm: 0, other: 0, total: 0, allocated: 0 }
  for (const path of readdirSync('/data', { recursive: true })) {
    const stat = statSync('/data/' + path, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    const kind = { 'app.sqlite': 'db', 'app.sqlite-wal': 'wal', 'app.sqlite-shm': 'shm' }[path] ?? 'other'
    files[kind] += stat.size
    files.total += stat.size
    files.allocated += stat.blocks * 512
  }
  assert(files.db > 0)
  return files
}

export function processes() {
  const result = {}
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    if (Number(pid) === process.pid) continue
    const args = read('/proc/' + pid + '/cmdline').split('\0')
    if (!args[0]) continue
    let name
    if (args.includes('--instance')) name = 'rust'
    if (args.includes('--private')) name = 'node'
    if (args[0].endsWith('/esbuild')) name = 'esbuild'
    assert(name && !result[name], 'Unexpected service process: ' + args[0])
    const stat = read('/proc/' + pid + '/stat').split(') ')[1].split(' ')
    const memory = read('/proc/' + pid + '/smaps_rollup')
    result[name] = { pid: Number(pid), start: Number(stat[19]), ticks: Number(stat[11]) + Number(stat[12]),
      rssKiB: Number(memory.match(/^Rss:\s+(\d+)/m)[1]), pssKiB: Number(memory.match(/^Pss:\s+(\d+)/m)[1]) }
  }
  assert(result.rust && result.node)
  return result
}

export function inventory() {
  const db = new DatabaseSync('/data/app.sqlite', { readOnly: true, timeout: 5000 })
  const count = sql => db.prepare('SELECT count(*) AS n FROM ' + sql).get().n
  try {
    return {
      users: count('auth_user'), lists: count("light_spaces WHERE kind='list' AND json_array_length(state,'$.items')=20"),
      members: count("(SELECT spaceId FROM light_space_members WHERE status='active' GROUP BY spaceId HAVING count(*)=3)"),
      future: count("light_watches WHERE wakeAt > unixepoch()*1000 AND json_extract(data,'$.watch.checks')=0"),
      templates: count("light_app_shares WHERE kind='template' AND json_array_length(items)=1"),
      models: count('agent_model_calls'), messages: count('chat_messages'), outbox: count('auth_outbox'),
      changes: count("auth_changes WHERE kind='lightSpace'"), edits: count('light_space_edits'),
      journal: db.prepare('PRAGMA journal_mode').get().journal_mode,
    }
  } finally {
    db.close()
  }
}
