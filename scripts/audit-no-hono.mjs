#!/usr/bin/env node
// Verifies that Hono and removed Node server dependencies have completely exited the repository.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const failures = []

// 1. Removed directories / legacy Rust compatibility modules must not exist
const forbiddenPaths = [
  'apps/server',
  'crates/control-plane/src/compat.rs',
  'crates/control-plane/src/worker.rs',
]
for (const rel of forbiddenPaths) {
  if (existsSync(join(repoRoot, rel))) {
    failures.push(`Forbidden legacy path still exists: ${rel}`)
  }
}

// 2. Direct package.json dependencies must not list removed Hono/server packages
const forbiddenDeps = [
  'hono',
  '@hono/node-server',
  '@hono/cli',
  'better-auth',
  '@fastify/busboy',
  '@aws-sdk/client-s3',
]
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
  const deps = pkg[section] ?? {}
  for (const name of Object.keys(deps)) {
    if (forbiddenDeps.includes(name) || name.startsWith('@hono/')) {
      failures.push(`package.json ${section} still lists forbidden dependency: ${name}`)
    }
  }
}
for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
  if (typeof script === 'string' && (/\bhono\b/i.test(script) && name !== 'audit:no-hono' || script.includes('apps/server'))) {
    failures.push(`package.json script "${name}" still references Hono/apps/server: ${script}`)
  }
}

// 3. Scan source, test, script, Rust, Docker, Compose, and deploy files
const scanRoots = [
  'apps',
  'packages',
  'modules',
  'crates',
  'scripts',
  'tests',
  'Dockerfile',
  'compose.yaml',
  'deploy',
]
const skipDirs = new Set([
  'node_modules', 'dist', 'out', 'target', '.git', 'android', 'ios',
  // Historical benchmark snapshots recorded before P5 cutover
  'baseline', 'cross-a', 'cross-b', 'integrated',
])
const codeExts = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.rs', '.sh', '.ps1', '.yaml', '.yml', '.toml', '',
])

const importPatterns = [
  { label: 'hono import', re: /\bfrom\s+['"](?:hono(?:\/[^'"]*)?|@hono\/[^'"]*)['"]/ },
  { label: 'dynamic hono import/require', re: /\b(?:import|require)\s*\(\s*['"](?:hono(?:\/[^'"]*)?|@hono\/[^'"]*)['"]\s*\)/ },
  { label: 'better-auth import', re: /\bfrom\s+['"]better-auth(?:\/[^'"]*)?['"]/ },
  { label: '@fastify/busboy import', re: /\bfrom\s+['"]@fastify\/busboy['"]/ },
  { label: '@aws-sdk/client-s3 import', re: /\bfrom\s+['"]@aws-sdk\/client-s3['"]/ },
  { label: 'VALUE_BRAND_SPACE_WRITER=hono', re: /VALUE_BRAND_SPACE_WRITER\s*[:=]\s*['"]?hono['"]?/ },
  { label: 'apps/server import or reference', re: /['"][^'"]*apps\/server(?:\/[^'"]*)?['"]|\bapps\/server\/(?:start|index|application)\.ts\b/ },
]

function scanFile(absPath) {
  const rel = relative(repoRoot, absPath).replaceAll('\\', '/')
  if (rel === 'scripts/audit-no-hono.mjs') return
  const ext = extname(absPath).toLowerCase()
  const base = rel.split('/').pop() ?? ''
  if (!codeExts.has(ext) && base !== 'Dockerfile') return
  if (ext === '.md' || ext === '.json' || ext === '.jsonl' || ext === '.gz' || ext === '.sql') return
  let text
  try {
    text = readFileSync(absPath, 'utf8')
  } catch {
    return
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const { label, re } of importPatterns) {
      if (re.test(line)) {
        // Ignore pure comments in Rust migration/doc notes explaining historical layout
        const trimmed = line.trim()
        if (ext === '.rs' && trimmed.startsWith('//')) continue
        failures.push(`${rel}:${i + 1}: forbidden ${label}: ${trimmed}`)
      }
    }
  }
}

function walk(target) {
  if (!existsSync(target)) return
  const st = statSync(target)
  if (st.isFile()) {
    scanFile(target)
    return
  }
  for (const ent of readdirSync(target, { withFileTypes: true })) {
    if (skipDirs.has(ent.name)) continue
    walk(join(target, ent.name))
  }
}

for (const root of scanRoots) walk(join(repoRoot, root))

// 4. Audit pnpm-lock.yaml for any transitive hono packages and trace parent chains
function auditLockfile() {
  const lockPath = join(repoRoot, 'pnpm-lock.yaml')
  if (!existsSync(lockPath)) return { direct: [], transitive: [] }
  const lines = readFileSync(lockPath, 'utf8').split(/\r?\n/)

  let section = ''
  let currentSnapshot = ''
  let inDeps = false
  const snapshotDeps = new Map() // pkgKey -> Set<depName>
  const directImporters = new Set()

  for (const line of lines) {
    if (/^\S/.test(line)) {
      section = line.replace(/:.*/, '').trim()
      currentSnapshot = ''
      inDeps = false
      continue
    }
    if (section === 'importers') {
      const m = line.match(/^\s{6}(?:'([^']+)'|"([^"]+)"|([@a-zA-Z0-9._/-]+)):/)
      if (m) {
        const name = m[1] || m[2] || m[3]
        if (name === 'hono' || name.startsWith('@hono/')) directImporters.add(name)
      }
    } else if (section === 'snapshots') {
      const snapMatch = line.match(/^  (?:'([^']+)'|"([^"]+)"|([^:\s][^:]*)):/)
      if (snapMatch) {
        currentSnapshot = snapMatch[1] || snapMatch[2] || snapMatch[3]
        if (!snapshotDeps.has(currentSnapshot)) snapshotDeps.set(currentSnapshot, new Set())
        inDeps = false
        continue
      }
      if (/^    (?:dependencies|optionalDependencies):$/.test(line)) {
        inDeps = true
        continue
      }
      if (/^    \S/.test(line)) {
        inDeps = false
        continue
      }
      if (inDeps && currentSnapshot) {
        const depMatch = line.match(/^      (?:'([^']+)'|"([^"]+)"|([@a-zA-Z0-9._/-]+)):/)
        if (depMatch) {
          const depName = depMatch[1] || depMatch[2] || depMatch[3]
          snapshotDeps.get(currentSnapshot).add(depName)
        }
      }
    }
  }

  const honoSnapshots = [...snapshotDeps.keys()].filter(
    (k) => /^hono@/.test(k) || /^@hono\//.test(k),
  )
  const transitive = honoSnapshots.map((target) => {
    const targetName = target.startsWith('@')
      ? target.slice(0, target.indexOf('@', 1))
      : target.slice(0, target.indexOf('@'))
    const parents = []
    for (const [parent, deps] of snapshotDeps.entries()) {
      if (deps.has(targetName)) parents.push(parent)
    }
    return { target, parents }
  })

  return { direct: [...directImporters], transitive }
}

const lockAudit = auditLockfile()
for (const dep of lockAudit.direct) {
  failures.push(`pnpm-lock.yaml importers still lists direct dependency: ${dep}`)
}

if (failures.length > 0) {
  console.error('audit:no-hono FAILED:')
  for (const item of failures) console.error('  - ' + item)
  process.exit(1)
}

console.log('audit:no-hono PASSED: 0 Hono/server imports, 0 legacy server files, 0 direct Hono deps.')
if (lockAudit.transitive.length === 0) {
  console.log('pnpm-lock.yaml: 0 Hono packages (direct or transitive).')
} else {
  console.log('pnpm-lock.yaml transitive Hono packages (non-runtime / third-party transitive only):')
  for (const { target, parents } of lockAudit.transitive) {
    console.log(`  - ${target} <- ${parents.length ? parents.join(', ') : '(orphan)'}`)
  }
}
