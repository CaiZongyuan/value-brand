import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(import.meta.resolve('@hono/cli/dist/cli.js'))
const suites = [
  'smoke', 'polls', 'agent-controls', 'membership', 'device-smoke', 'mobile-native', 'inline-apps',
  'light-app-shares', 'light-spaces', 'space-items', 'widget-flow', 'project-functions',
]

function batch(file, product) {
  const output = execFileSync(process.execPath, [cli, 'batch', file, 'apps/server/index.ts', '--compact'], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, VALUE_BRAND_PRODUCT: product, MODULES: '', MODEL_GATEWAY: 'mock', FILE_STORAGE: 'local' },
  })
  // Hono CLI 1.0.1 can exit successfully with failed expectations in the summary.
  const { ok, data } = JSON.parse(output)
  const summary = data?.summary
  if (!ok || !summary?.total || summary.failed !== 0 || summary.passed !== summary.total) {
    const failed = data?.steps?.filter(step => !step.pass).map(({ method, path, diff }) => ({ method, path, diff }))
    throw Error(file + ' failed: ' + JSON.stringify(failed ?? summary))
  }
  console.log(product, file, summary.passed)
}

batch('tests/blank.jsonl', 'blank')
for (const suite of suites) batch('tests/' + suite + '.jsonl', 'vivian')
batch('packages/devices/tests/community.jsonl', 'vivian')
