import { spawn } from 'node:child_process'
import electron from 'electron'

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const desktop = spawn(electron, ['apps/desktop/main.cjs'], { stdio: 'inherit', env })
desktop.on('exit', (code) => {
  process.exitCode = code ?? 1
})
