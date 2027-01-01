// Run under Electron on the Windows runner. Use the packaged worker with an in-memory
// SQLite database and a single local reply in place of a live model provider.
const { app, nativeImage, utilityProcess } = require('electron')
const { existsSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

const output = join(__dirname, 'out/win32-x64')
const unpacked = join(output, 'dist/win-unpacked')
const archive = join(unpacked, 'resources/app.asar')
const profile = join(output, 'smoke-profile')
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.disableHardwareAcceleration()

function fail(message) {
  console.error(message)
  app.exit(1)
}

async function verifyWindowsIcons() {
  for (const name of ['win32-light.ico', 'win32-dark.ico']) {
    const file = join(unpacked, 'resources/icons', name)
    if (!existsSync(file)) continue
    if (nativeImage.createFromPath(file).isEmpty()) fail('Windows icon decoded empty: ' + file)
  }
  const executable = join(unpacked, 'Fioly TEST.exe')
  const prodExecutable = join(unpacked, 'Fioly.exe')
  const target = existsSync(prodExecutable) ? prodExecutable : executable
  if (existsSync(target)) {
    const icon = await app.getFileIcon(target)
    if (icon.isEmpty()) fail('Executable shell icon decoded empty: ' + target)
  }
}

app.whenReady().then(async () => {
  await verifyWindowsIcons()
  setTimeout(() => fail('Packaged device worker timed out'), 30000)
  const worker = utilityProcess.fork(join(archive, 'out/device-worker.cjs'))
  const expected = ['generate', 'finish', 'complete']
  worker.on('exit', () => {
    if (expected.length) fail('Worker exited before completion')
  })
  worker.on('message', message => {
    const action = message.type === 'step' ? message.step.kind : message.type
    if (action !== expected.shift()) return fail('Unexpected worker event ' + action)
    if (action === 'complete') return app.exit(0)
    const value = action === 'generate' ? { kind: 'turn', turn: { text: 'test', calls: [] } } : { kind: 'done' }
    worker.postMessage({ type: 'reply', id: message.id, value })
  })
  worker.postMessage({ type: 'start', job: { runId: 'release-check', prompt: 'test', tools: [] } })
}).catch(fail)
