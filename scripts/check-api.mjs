import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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

function resolveControlBinary(explicit) {
  const exe = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
  const candidates = []
  if (explicit) candidates.push(resolve(explicit))
  if (process.env.VALUE_BRAND_CONTROL_BINARY) candidates.push(resolve(process.env.VALUE_BRAND_CONTROL_BINARY))
  if (process.env.VALUE_BRAND_SPACE_BINARY) candidates.push(resolve(process.env.VALUE_BRAND_SPACE_BINARY))
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'debug', exe))
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'release', exe))
  }
  candidates.push(resolve('target', 'debug', exe), resolve('target', 'release', exe))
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
  throw new Error(
    `Cannot find ${exe}. Build with "cargo build -p value-brand-control" or pass --binary / VALUE_BRAND_CONTROL_BINARY.`,
  )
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

function suiteEnv(product, dataDir, port) {
  return {
    VALUE_BRAND_PRODUCT: product,
    MODULES: '',
    MODEL_GATEWAY: 'mock',
    FILE_STORAGE: 'local',
    NODE_ENV: 'development',
    DATA_DIR: dataDir,
    HOST: '127.0.0.1',
    PORT: String(port),
    BETTER_AUTH_SECRET: randomBytes(40).toString('hex'),
    BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
    CENTRIFUGO_TOKEN_SECRET: randomBytes(40).toString('hex'),
    CENTRIFUGO_API_KEY: randomBytes(40).toString('hex'),
    VALUE_BRAND_SPACE_WRITER: undefined,
  }
}

function removeTempDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {}
}

async function runSuiteInHono(file, product) {
  const result = await runJsonlSuite(file, {
    mode: 'hono',
    compact: true,
    env: {
      VALUE_BRAND_PRODUCT: product,
      MODULES: '',
      MODEL_GATEWAY: 'mock',
      FILE_STORAGE: 'local',
    },
  })
  const summary = assertPassed(file, result)
  console.log(product, file, summary.passed)
}

async function runSuiteAgainstBaseUrl(file, product, baseUrl) {
  const result = await runJsonlSuite(file, { baseUrl })
  const summary = assertPassed(file, result)
  console.log(product, file, summary.passed)
}

async function runSuiteInSpawnedServer(file, product, command, args, headers = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), `vb-check-${product}-`))
  const port = await allocatePort()
  const server = await spawnServer({
    command,
    args,
    env: suiteEnv(product, dataDir, port),
    readyPath: '/api/health',
  })
  try {
    const result = await runJsonlSuite(file, { baseUrl: server.baseUrl, headers })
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
  --mode <hono|axum|http>  Execution mode (default: hono, or http when --base-url/API_BASE_URL is set)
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
const mode = opts.mode ?? (baseUrl ? 'http' : 'hono')
if (!['hono', 'axum', 'http'].includes(mode)) {
  throw new Error(`Unknown --mode "${mode}". Expected hono, axum, or http.`)
}

const selected = selectSuites(opts)

if (baseUrl && !opts.mode) {
  for (const { file, product } of selected) {
    await runSuiteAgainstBaseUrl(file, product, baseUrl)
  }
} else if (mode === 'hono') {
  for (const { file, product } of selected) {
    await runSuiteInHono(file, product)
  }
} else if (mode === 'http') {
  if (baseUrl) {
    for (const { file, product } of selected) {
      await runSuiteAgainstBaseUrl(file, product, baseUrl)
    }
  } else {
    // Node fetch sends `sec-fetch-mode: cors`, so Better Auth's CSRF check on Hono
    // expects an Origin header when a step omits one. Step-level headers still win.
    for (const { file, product } of selected) {
      await runSuiteInSpawnedServer(
        file,
        product,
        process.execPath,
        ['--import', 'tsx', 'apps/server/start.ts'],
        { origin: 'http://localhost' },
      )
    }
  }
} else if (mode === 'axum') {
  const binary = resolveControlBinary(opts.binary)
  for (const { file, product } of selected) {
    await runSuiteInSpawnedServer(file, product, binary, ['--instance'])
  }
}
