// Run under Electron on the Windows runner. Use the packaged worker with an in-memory
// SQLite database and a single local reply in place of a live model provider.
const { app, utilityProcess } = require('electron')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')

const output = join(__dirname, 'out/win32-x64')
const archive = join(output, 'dist/win-unpacked/resources/app.asar')
const profile = join(output, 'smoke-profile')
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.disableHardwareAcceleration()

function fail(message) {
  console.error(message)
  app.exit(1)
}

app.whenReady().then(() => {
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
