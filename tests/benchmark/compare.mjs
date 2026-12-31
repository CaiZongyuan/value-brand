// node tests/benchmark/compare.mjs > comparison.csv
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

function report(name) {
  const file = join(import.meta.dirname, name + '.jsonl.gz')
  const script = join(import.meta.dirname, 'report.mjs')
  return JSON.parse(execFileSync(process.execPath, [script, file], { encoding: 'utf8' }))
}
const initial = report('samples')
const final = report('final')
const https = report('https')
const direct = report('direct')
function difference(old, value) {
  const delta = value - old
  return [delta.toFixed(3), old === 0 ? '' : (100 * delta / old).toFixed(2)]
}
console.log('transport,template,metric,old,old_min,old_max,pre,pre_min,pre_max,final,final_min,final_max,' +
  'pre_minus_old,pre_vs_old_pct,final_minus_pre,final_vs_pre_pct,final_minus_old,final_vs_old_pct')
function compare(transport, template, old, pre, post) {
  for (const key of Object.keys(old)) {
    if (!Array.isArray(old[key]) || !old[key].length || !post[key]?.length) continue
    const first = old[key][0]
    const second = pre[key][0]
    const third = post[key][0]
    console.log([transport, template, key, ...old[key], ...pre[key], ...post[key],
      ...difference(first, second), ...difference(second, third), ...difference(first, third)].join(','))
  }
}
for (const template of ['blank', 'community']) {
  compare('http', template, initial[template + '/history/A'], initial[template + '/history/D'], final[template + '/candidate/D'])
}
for (const [transport, data] of [['https', https], ['http-paired', direct]]) {
  compare(transport, 'community', data['community/release/A'], data['community/before/D'], data['community/after/D'])
}
