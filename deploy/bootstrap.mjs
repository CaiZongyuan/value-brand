// Run once via stdin inside a disposable app container. Keep the credentials
// out of Compose, the host's instance directory and the persistent data volume.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// The probe runs without network access or instance mounts. Ask this image's
// control-plane binary about SSE before choosing a Compose layout or stopping a service.
const probe = process.argv[1] === 'probe'
const [email, password] = probe
  ? ['probe@example.test', randomBytes(24).toString('hex')]
  : readFileSync(0, 'utf8').split('\n')
const dir = mkdtempSync(join(tmpdir(), 'vivian-'))
try {
  const bootstrapFile = join(dir, 'admin.json')
  writeFileSync(
    bootstrapFile,
    JSON.stringify([{ email, name: 'Administrator', role: 'admin', password }]),
    { mode: 0o600 },
  )
  const child = spawn('value-brand-control', ['--instance'], {
    env: {
      ...process.env,
      AUTH_BOOTSTRAP_FILE: bootstrapFile,
      DATA_DIR: probe ? dir : (process.env.DATA_DIR || '/data'),
      HOST: '127.0.0.1',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })))
  try {
    const address = await new Promise((resolve, reject) => {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      const timer = setTimeout(() => {
        rl.close()
        reject(new Error('Timed out waiting for value-brand-control startup'))
      }, 30_000)
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line.trim())
          if (typeof parsed.address === 'string' && parsed.address) {
            clearTimeout(timer)
            rl.close()
            resolve(parsed.address)
          }
        } catch {}
      })
      closed.then(({ code, signal }) => {
        clearTimeout(timer)
        rl.close()
        reject(new Error(`value-brand-control exited before ready (code=${code}, signal=${signal})`))
      })
    })
    if (probe) {
      const response = await fetch(`http://${address}/api/server-info`, {
        signal: AbortSignal.timeout(5_000),
      })
      const info = await response.json()
      if (!response.ok || !info.id || !info.capabilities) throw new Error('Missing server capabilities')
      console.log(info.capabilities.realtimeSse === true ? 'sse' : 'centrifugo')
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000))])
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
