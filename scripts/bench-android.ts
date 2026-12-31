import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    package: { type: 'string', default: 'com.valuebrand.app' },
    seconds: { type: 'string', default: '10' },
  },
})
const duration = Number(values.seconds)
if (!values.serial || !Number.isInteger(duration) || duration < 1 || duration > 3600) {
  throw new Error('Usage: pnpm bench:android --serial emulator-5554 [--seconds 10]')
}
const pkg = values.package
if (!/^com[.]valuebrand[.][a-z0-9_.]+$/i.test(pkg)) throw new Error('Expected an Android package ID starting with com.valuebrand.')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
const adb = sdk ? join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb'
function shell(...args: string[]) {
  return execFileSync(adb, ['-s', values.serial!, 'shell', ...args], {
    encoding: 'utf8',
    timeout: 10000,
  }).trim()
}
const pid = shell('pidof', pkg)
if (!/^[0-9]+$/.test(pid)) throw new Error('Start the app before measuring')
const ticksPerSecond = Number(shell('getconf', 'CLK_TCK'))
const emulator = shell('getprop', 'ro.kernel.qemu') === '1' || values.serial.startsWith('emulator-')
const round = (value: number) => Math.round(value * 100) / 100
function readCounter() {
  const status = shell('cat', '/proc/' + pid + '/stat')
  const fields = status.slice(status.lastIndexOf(')') + 2).split(' ')
  return { time: performance.now(), ticks: Number(fields[11]) + Number(fields[12]), start: fields[19] }
}
function footprint() {
  const info = shell('dumpsys', 'meminfo', pkg)
  const pss = info.match(/TOTAL PSS: +([0-9]+)/)
  const rss = info.match(/TOTAL RSS: +([0-9]+)/)
  return {
    pssMiB: pss ? round(Number(pss[1]) / 1024) : null,
    rssMiB: rss ? round(Number(rss[1]) / 1024) : null,
  }
}
function charge() {
  if (emulator) return null
  const battery = shell('dumpsys', 'battery')
  const counter = battery.match(/Charge counter: +([0-9]+)/)
  return !counter || /powered: true/.test(battery) || Number(counter[1]) <= 0 ? null : Number(counter[1])
}
const before = footprint()
const initial = charge()
const start = readCounter()
console.error('Sampling the Android host process for ' + duration + ' s')
await wait(duration * 1000)
const end = readCounter()
if (end.start !== start.start || shell('pidof', pkg) !== pid)
  throw new Error('Process changed during the sample')
const remaining = charge()
const elapsed = (end.time - start.time) / 1000
console.log(
  JSON.stringify(
    {
      package: pkg,
      emulator,
      seconds: round(elapsed),
      before,
      after: footprint(),
      hostCpuPercentOfCore: round((100 * (end.ticks - start.ticks)) / ticksPerSecond / elapsed),
      wholeDeviceMicroampHours:
        initial !== null && remaining !== null && initial >= remaining ? initial - remaining : null,
    },
    null,
    2,
  ),
)
