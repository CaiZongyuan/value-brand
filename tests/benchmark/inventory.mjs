// Compare the complete Git index to the audit's ownership map. Print one TSV row per tracked file.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const git = args => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)
const tracked = git(['ls-files', '-z'])
const commit = git(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])
assert.deepEqual(tracked, commit, 'Run after committing staged paths')
const source = readFileSync(new URL('../../docs/audit-4/coverage.md', import.meta.url), 'utf8')
const assignments = new Map()
for (const line of source.split('\n')) {
  if (!line.startsWith('| `')) continue
  const [, scope, owner, method, evidence] = line.split('|').map(value => value.trim())
  assert.ok(owner && method && evidence, line)
  for (const path of scope.split(', ')) {
    const key = path.slice(1, -1)
    assert.ok(!assignments.has(key), 'Duplicate scope ' + key)
    assignments.set(key, { owner, count: 0 })
  }
}
const lines = ['file\tscope\towner']
for (const file of tracked) {
  const keys = [...assignments.keys()].filter(key => file === key || file.startsWith(key + '/'))
  const scope = keys.sort((a,b) => b.length - a.length)[0]
  assert.ok(scope, 'Missing owner for ' + file)
  const entry = assignments.get(scope)
  entry.count++
  lines.push([file, scope, entry.owner].join('\t'))
}
for (const [scope, entry] of assignments) assert.ok(entry.count, 'Unused scope ' + scope)
console.error(tracked.length, 'files,', assignments.size, 'scopes')
console.log(lines.join('\n'))
