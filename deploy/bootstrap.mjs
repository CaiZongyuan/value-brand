// Run once via stdin inside a disposable app container. Keep the credentials
// out of Compose, the host's instance directory and the persistent data volume.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApplication } from './apps/server/application.ts'

// The probe runs without network access or instance mounts. Ask this image's
// application about SSE before choosing a Compose layout or stopping a service.
const probe = process.argv[1] === 'probe'
const [email, password] = probe
  ? ['probe@example.test', randomBytes(24).toString('hex')]
  : readFileSync(0, 'utf8').split('\n')
const dir = mkdtempSync(join(tmpdir(), 'vivian-'))
try {
  process.env.AUTH_BOOTSTRAP_FILE = join(dir, 'admin.json')
  writeFileSync(process.env.AUTH_BOOTSTRAP_FILE, JSON.stringify([
    { email, name: 'Administrator', role: 'admin', password },
  ]), { mode: 0o600 })
  const runtime = await createApplication(probe ? dir : process.env.DATA_DIR, false)
  try {
    if (probe) {
      const response = await runtime.app.request('/api/server-info')
      const info = await response.json()
      if (!response.ok || !info.id || !info.capabilities) throw new Error('Missing server capabilities')
      console.log(info.capabilities.realtimeSse === true ? 'sse' : 'centrifugo')
    }
  } finally {
    await runtime.close()
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
