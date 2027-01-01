#!/usr/bin/env node
// Starts the standalone Rust Axum control plane (`value-brand-control --instance`),
// ensuring `dist/pi-worker.min.mjs` and the control-plane binary are built first.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const envFile = join(repoRoot, '.env')
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    const preserved = Object.fromEntries(
      Object.entries(process.env).filter(([, value]) => value !== undefined),
    )
    process.loadEnvFile(envFile)
    for (const [key, value] of Object.entries(preserved)) {
      process.env[key] = value
    }
  } catch (err) {
    console.warn(`Warning: failed to load ${envFile}: ${err?.message ?? err}`)
  }
}

const exe = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
const workerBundle = join(repoRoot, 'dist', 'pi-worker.min.mjs')

function cargoEnv() {
  const env = { ...process.env }
  const cacheCandidates = [join(repoRoot, '.cache', 'huacnlee-cargo')]
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (commonDir) {
      cacheCandidates.push(join(dirname(resolve(repoRoot, commonDir)), '.cache', 'huacnlee-cargo'))
    }
  } catch {}
  for (const dir of cacheCandidates) {
    if (existsSync(dir)) {
      env.PATH = `${dir}${delimiter}${env.PATH ?? ''}`
      break
    }
  }
  return env
}

function findControlBinary() {
  const candidates = []
  if (process.env.VALUE_BRAND_CONTROL_BINARY) candidates.push(resolve(process.env.VALUE_BRAND_CONTROL_BINARY))
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'debug', exe))
    candidates.push(resolve(process.env.CARGO_TARGET_DIR, 'release', exe))
  }
  candidates.push(resolve(repoRoot, 'target', 'debug', exe), resolve(repoRoot, 'target', 'release', exe))
  try {
    const meta = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
      cwd: repoRoot,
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
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (commonDir) {
      const root = dirname(resolve(repoRoot, commonDir))
      candidates.push(resolve(root, 'target', 'debug', exe), resolve(root, 'target', 'release', exe))
    }
  } catch {}
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

if (!existsSync(workerBundle)) {
  console.log('Building standalone Pi runtime worker bundle...')
  execFileSync(process.execPath, [join(repoRoot, 'scripts', 'build-worker.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
}

let binary = findControlBinary()
if (!binary) {
  console.log('Building value-brand-control (Rust debug binary)...')
  execFileSync('cargo', ['build', '-p', 'value-brand-control'], {
    cwd: repoRoot,
    env: cargoEnv(),
    stdio: 'inherit',
  })
  binary = findControlBinary()
}

if (!binary) {
  console.error(`Failed to locate ${exe} after cargo build -p value-brand-control.`)
  process.exit(1)
}

const extraArgs = process.argv.slice(2)
const child = spawn(binary, ['--instance', ...extraArgs], {
  cwd: repoRoot,
  env: {
    ...process.env,
    PI_WORKER_PATH: process.env.PI_WORKER_PATH || workerBundle,
  },
  stdio: 'inherit',
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal)
  })
}

child.once('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 0)
})
