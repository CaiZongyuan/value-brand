import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { runJsonlSuite, spawnServer } from './run-jsonl.mjs'

const VIVIAN_SUITES = [
  'smoke', 'polls', 'agent-controls', 'membership', 'device-smoke', 'mobile-native', 'inline-apps',
  'light-app-shares', 'light-spaces', 'space-items', 'widget-flow', 'project-functions',
]

const ALL_SUITES = [
  { file: 'tests/blank.jsonl', product: 'blank' },
  ...VIVIAN_SUITES.map((suite) => ({ file: `tests/${suite}.jsonl`, product: 'vivian' })),
  { file: 'packages/devices/tests/community.jsonl', product: 'vivian' },
]

function parseArgs(argv) {
  const opts = {
    mode: undefined,
    baseUrl: undefined,
    binary: undefined,
    product: undefined,
    filters: [],
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--base-url') {
      opts.baseUrl = argv[++i]
    } else if (arg.startsWith('--base-url=')) {
      opts.baseUrl = arg.slice('--base-url='.length)
    } else if (arg === '--mode') {
      opts.mode = argv[++i]
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length)
    } else if (arg === '--binary') {
      opts.binary = argv[++i]
    } else if (arg.startsWith('--binary=')) {
      opts.binary = arg.slice('--binary='.length)
    } else if (arg === '--product') {
      opts.product = argv[++i]
    } else if (arg.startsWith('--product=')) {
      opts.product = arg.slice('--product='.length)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      opts.filters.push(arg)
    }
  }
  return opts
}

function cargoEnv() {
  const env = { ...process.env }
  const candidates = [resolve('.cache', 'huacnlee-cargo')]
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (commonDir) {
      candidates.push(resolve(dirname(resolve(commonDir)), '.cache', 'huacnlee-cargo'))
    }
  } catch {}
  for (const dir of candidates) {
    if (existsSync(dir)) {
      env.PATH = `${dir}${delimiter}${env.PATH ?? ''}`
      break
    }
  }
  return env
}

function findControlBinary(explicit) {
  const exe = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
  const candidates = []
  if (explicit) candidates.push(resolve(explicit))
  if (process.env.VALUE_BRAND_CONTROL_BINARY) candidates.push(resolve(process.env.VALUE_BRAND_CONTROL_BINARY))
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'debug', exe))
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'release', exe))
  }
  candidates.push(resolve('target', 'debug', exe), resolve('target', 'release', exe))
  try {
    const meta = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
      env: cargoEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }))
    if (typeof meta?.target_directory === 'string' && meta.target_directory) {
      candidates.push(resolve(meta.target_directory, 'debug', exe), resolve(meta.target_directory, 'release', exe))
    }
  } catch {}
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (commonDir) {
      const repoRoot = dirname(resolve(commonDir))
      candidates.push(resolve(repoRoot, 'target', 'debug', exe), resolve(repoRoot, 'target', 'release', exe))
    }
  } catch {}
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function resolveControlBinary(explicit) {
  const existing = findControlBinary(explicit)
  if (existing) return existing
  if (explicit) {
    throw new Error(`Control binary not found at --binary ${explicit}`)
  }
  console.log('Building value-brand-control (Rust debug binary)...')
  execFileSync('cargo', ['build', '-p', 'value-brand-control'], {
    env: cargoEnv(),
    stdio: 'inherit',
  })
  const built = findControlBinary()
  if (built) return built
  throw new Error(
    'Cannot find value-brand-control after cargo build. Pass --binary / VALUE_BRAND_CONTROL_BINARY.',
  )
}

function ensureWorkerBundle() {
  const workerPath = resolve('dist', 'pi-worker.min.mjs')
  if (!existsSync(workerPath)) {
    console.log('Building dist/pi-worker.min.mjs...')
    execFileSync(process.execPath, [resolve('scripts', 'build-worker.mjs')], {
      stdio: 'inherit',
    })
  }
  return workerPath
}

function assertPassed(file, result) {
  const { ok, data } = result
  const summary = data?.summary
  if (!ok || !summary?.total || summary.failed !== 0 || summary.passed !== summary.total) {
    const failed = data?.steps
      ?.filter((step) => !step.pass)
      .map(({ method, path, status, diff, error }) => ({ method, path, status, diff, error }))
    throw new Error(`${file} failed: ${JSON.stringify(failed ?? result.error ?? summary)}`)
  }
  return summary
}

function allocatePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer()
    server.unref()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)))
    })
  })
}

function suiteEnv(product, dataDir, port, workerPath) {
  return {
    VALUE_BRAND_PRODUCT: product,
    MODULES: '',
    MODEL_GATEWAY: 'mock',
    FILE_STORAGE: 'local',
    NODE_ENV: 'development',
    DATA_DIR: dataDir,
    HOST: '127.0.0.1',
    PORT: String(port),
    PI_WORKER_PATH: workerPath,
    BETTER_AUTH_SECRET: randomBytes(40).toString('hex'),
    BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
    CENTRIFUGO_TOKEN_SECRET: randomBytes(40).toString('hex'),
    CENTRIFUGO_API_KEY: randomBytes(40).toString('hex'),
  }
}

function removeTempDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {}
}

async function runSuiteAgainstBaseUrl(file, product, baseUrl) {
  const result = await runJsonlSuite(file, { baseUrl })
  const summary = assertPassed(file, result)
  console.log(product, file, summary.passed)
}

async function runSuiteInAxum(file, product, binary, workerPath) {
  const dataDir = mkdtempSync(join(tmpdir(), `vb-check-${product}-`))
  const port = await allocatePort()
  const server = await spawnServer({
    command: binary,
    args: ['--instance'],
    env: suiteEnv(product, dataDir, port, workerPath),
    readyPath: '/api/health',
  })
  try {
    const result = await runJsonlSuite(file, { baseUrl: server.baseUrl })
    const summary = assertPassed(file, result)
    console.log(product, file, summary.passed)
  } finally {
    await server.close()
    removeTempDir(dataDir)
  }
}

function selectSuites(opts) {
  let selected = ALL_SUITES
  if (opts.product) {
    selected = selected.filter((entry) => entry.product === opts.product)
  }
  if (opts.filters.length > 0) {
    selected = selected.filter((entry) =>
      opts.filters.some((f) => entry.file === f || entry.file.endsWith(`/${f}`) || entry.file.endsWith(`/${f}.jsonl`)),
    )
  }
  if (selected.length === 0) {
    throw new Error('No API suites matched the provided filters')
  }
  return selected
}

const USAGE = `Usage: node scripts/check-api.mjs [options] [suite...]

Options:
  --mode <axum|http>       Execution mode (default: axum, or http when --base-url/API_BASE_URL is set)
  --base-url <url>         Run against an already-running HTTP server (or set API_BASE_URL)
  --binary <path>          Path to value-brand-control binary for --mode axum
  --product <blank|vivian> Filter suites by product
  -h, --help               Show this help message`

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log(USAGE)
  process.exit(0)
}

const baseUrl = opts.baseUrl ?? process.env.API_BASE_URL
const mode = opts.mode ?? (baseUrl ? 'http' : 'axum')
if (!['axum', 'http'].includes(mode)) {
  throw new Error(`Unknown --mode "${mode}". Expected axum or http.`)
}

const selected = selectSuites(opts)

if (mode === 'http') {
  if (!baseUrl) {
    throw new Error('--mode http requires --base-url <url> or API_BASE_URL')
  }
  for (const { file, product } of selected) {
    await runSuiteAgainstBaseUrl(file, product, baseUrl)
  }
} else {
  const workerPath = ensureWorkerBundle()
  const binary = resolveControlBinary(opts.binary)
  for (const { file, product } of selected) {
    await runSuiteInAxum(file, product, binary, workerPath)
  }
}
