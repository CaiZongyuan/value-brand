// Three isolated 4-core slots on a 15+ vCPU Docker daemon. Rotate placement each round.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const [folder, groups, oldImage, currentImage] = process.argv.slice(2)
if (!folder || !/^[ABCDE]+$/.test(groups) || !oldImage || !currentImage) {
  throw Error('Usage: node tests/benchmark/matrix.mjs OUTPUT_DIR ABDC OLD_IMAGE CURRENT_IMAGE')
}
mkdirSync(folder, { recursive: true })
const jobs = []
for (let round = 1; round <= 3; round++) {
  const shift = (round - 1) % groups.length
  const order = groups.slice(shift) + groups.slice(0, shift)
  for (const template of ['community', 'blank']) {
    for (const group of order) jobs.push({ group, template, round })
  }
}
const active = []
async function lane(slot) {
  while (jobs.length) {
    const {group, template, round} = jobs.shift()
    const output = resolve(folder, [template, group, round].join('-') + '.json')
    if (existsSync(output)) throw Error('Use a fresh output directory')
    const child = spawn(process.execPath, [resolve(import.meta.dirname, 'stack.mjs'), group, template,
      group === 'A' ? oldImage : currentImage, output, String(slot)], { stdio: 'inherit', windowsHide: true })
    const closed = once(child, 'close').then(([code]) => {
      if (code !== 0) process.exitCode = 1
    })
    active.push(closed)
    // Idle cooldowns can overlap. Never run two active loads on the same cores.
    while (child.exitCode === null && child.signalCode === null) {
      await sleep(3000)
      if (!existsSync(output)) continue
      let data
      try { data = JSON.parse(readFileSync(output, 'utf8')) } catch { continue }
      if (data.phases.length) break
    }
  }
}
await Promise.all([0,1,2].map(lane))
await Promise.all(active)
