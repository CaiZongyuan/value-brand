// Run once via stdin inside a disposable app container. Keep the credentials
// out of Compose, the host's instance directory and the persistent data volume.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApplication } from './apps/server/application.ts'

const [email, password] = readFileSync(0, 'utf8').split('\n')
const dir = mkdtempSync(join(tmpdir(), 'vivian-'))
try {
  process.env.AUTH_BOOTSTRAP_FILE = join(dir, 'admin.json')
  writeFileSync(process.env.AUTH_BOOTSTRAP_FILE, JSON.stringify([
    { email, name: 'Administrator', role: 'admin', password },
  ]), { mode: 0o600 })
  const runtime = await createApplication(process.env.DATA_DIR, false)
  await runtime.close()
} finally {
  rmSync(dir, { recursive: true, force: true })
}
