// Run corresponding deployments at the same time on separate cores, rotating CPU placement.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const [output, old, baseline, candidate, seconds = '300'] = process.argv.slice(2)
const direct = process.argv.includes('--direct')
if (!candidate) throw Error('Expected OUTPUT_DIR OLD_IMAGE BASELINE_IMAGE CANDIDATE_IMAGE [seconds]')
mkdirSync(output, { recursive: true })
if (readdirSync(output).length) throw Error('Use a fresh output directory')
const variants = [['release','A',old], ['before','D',baseline], ['after','D',candidate]]
for (let round = 0; round < 3; round++) {
  const codes = await Promise.all(variants.map(async ([label,group,image], index) => {
    const slot = (round + index) % variants.length
    const file = resolve(output, label + '-' + (round + 1) + '.json')
    const args = [resolve(import.meta.dirname, 'stack.mjs'),group,'community',image,file,String(slot),seconds,'0']
    if (!direct) args.push('--tls')
    // Use a private test network for each lane without exhausting Compose's default address pool.
    const env = { ...process.env, BENCH_SUBNET: '192.0.2.' + (slot * 16) + '/28' }
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: 'inherit' })
    return (await once(child, 'close'))[0]
  }))
  if (codes.some(code => code !== 0)) throw Error('Incomplete paired round ' + (round + 1))
}
