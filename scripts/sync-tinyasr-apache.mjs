#!/usr/bin/env node
/**
 * TinyASR Apache-2.0 License Hygiene & Upgrade Helper.
 *
 * Audits or upgrades a staged `speech-runtime` checkout from legacy GPLv3 TinyASR assets
 * to upstream Apache-2.0 TinyASR (with `tinyasr_file_new` / `type: "file"` offline worker support):
 *
 *  - Default mode (`--check`): read-only audit of SHA-256 digests, worker `type: "file"` capability,
 *    legacy `tinyasr-source.tar.gz` presence, and `TinyASR-LICENSE.txt` compliance. Never modifies
 *    checked-in files or hashes.
 *  - Apply mode (`--apply --source <dir> [--pins <pins.json>]`): verifies every incoming asset's
 *    SHA-256 pin before touching disk, atomically copies verified TinyASR Web assets into
 *    `<runtime-dir>/bindings/web/build/tinyasr/`, refreshes hashes in `tinyasr-assets.mjs` when
 *    present, removes legacy GPLv3 `tinyasr-source.tar.gz`, and writes Apache-2.0 `TinyASR-LICENSE.txt`.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const CORE_ASSETS = [
  'tinyasr.wasm',
  'worker.js',
  'silero_vad.onnx',
]

const LANGUAGE_MODELS = [
  'zh.tzf',
  'en-ru-uk.tzf',
]

const ALL_KNOWN_ASSETS = [...CORE_ASSETS, ...LANGUAGE_MODELS]

const APACHE_2_LICENSE_NOTICE = `Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/

TinyASR WebAssembly Runtime & Models
Upstream License: Apache-2.0 (relicensed upstream from legacy GPLv3 builds)

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
`

const USAGE = `Usage: node scripts/sync-tinyasr-apache.mjs [options]

Options:
  --check                 Read-only verification of current speech-runtime TinyASR bundle (default)
  --apply                 Apply verified Apache-2.0 TinyASR upgrade (requires --source <dir>)
  --runtime-dir <dir>     Target speech-runtime directory (default: $SPEECH_RUNTIME_DIR or ./speech-runtime)
  --source <dir>          Directory containing staged upstream Apache-2.0 TinyASR web artifacts
  --pins <file.json>      Optional JSON map of { "<filename>": "<sha256-hex>" } expected digests
  --json                  Print machine-readable JSON report
  -h, --help              Show this help text

Examples:
  node scripts/sync-tinyasr-apache.mjs --check --runtime-dir ../speech-runtime
  node scripts/sync-tinyasr-apache.mjs --apply --runtime-dir ../speech-runtime --source /tmp/tinyasr-apache --pins pins.json`

export function parseArgs(argv) {
  const opts = {
    mode: 'check',
    runtimeDir: process.env.SPEECH_RUNTIME_DIR || 'speech-runtime',
    sourceDir: null,
    pinsFile: null,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--check') {
      opts.mode = 'check'
    } else if (arg === '--apply') {
      opts.mode = 'apply'
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--runtime-dir') {
      opts.runtimeDir = argv[++i]
    } else if (arg.startsWith('--runtime-dir=')) {
      opts.runtimeDir = arg.slice('--runtime-dir='.length)
    } else if (arg === '--source') {
      opts.sourceDir = argv[++i]
    } else if (arg.startsWith('--source=')) {
      opts.sourceDir = arg.slice('--source='.length)
    } else if (arg === '--pins') {
      opts.pinsFile = argv[++i]
    } else if (arg.startsWith('--pins=')) {
      opts.pinsFile = arg.slice('--pins='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return opts
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  const bytes = fs.readFileSync(filePath)
  hash.update(bytes)
  return { sha256: hash.digest('hex'), bytes: bytes.length }
}

export function loadPins(pinsFile) {
  if (!pinsFile) return null
  const raw = JSON.parse(fs.readFileSync(path.resolve(pinsFile), 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Pins file must be a JSON object mapping filenames to 64-char SHA-256 hex digests')
  }
  const normalized = {}
  for (const [name, digest] of Object.entries(raw)) {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/i.test(digest.trim())) {
      throw new Error(`Invalid SHA-256 pin for ${name}`)
    }
    normalized[name] = digest.trim().toLowerCase()
  }
  return normalized
}

export function extractAssetModuleHashes(assetsModulePath) {
  if (!fs.existsSync(assetsModulePath)) return {}
  const src = fs.readFileSync(assetsModulePath, 'utf8')
  const hashes = {}
  for (const name of ALL_KNOWN_ASSETS) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`['"]${escaped}['"]\\s*:\\s*['"]([0-9a-f]{64})['"]`, 'i')
    const m = src.match(re)
    if (m) hashes[name] = m[1].toLowerCase()
  }
  return hashes
}

export function inspectRuntime(runtimeDir, expectedPins = null) {
  const root = path.resolve(runtimeDir)
  const webDir = path.join(root, 'bindings', 'web')
  const tinyDir = path.join(webDir, 'build', 'tinyasr')
  const assetsModulePath = path.join(webDir, 'tinyasr-assets.mjs')
  const licensePath = path.join(root, 'TinyASR-LICENSE.txt')
  const legacyTarballPath = path.join(root, 'tinyasr-source.tar.gz')

  const exists = fs.existsSync(root)
  const moduleHashes = extractAssetModuleHashes(assetsModulePath)
  const pins = expectedPins || (Object.keys(moduleHashes).length ? moduleHashes : null)

  const assets = {}
  const missingCore = []
  const mismatched = []
  const presentLanguages = []

  for (const name of ALL_KNOWN_ASSETS) {
    const filePath = path.join(tinyDir, name)
    if (!fs.existsSync(filePath)) {
      if (CORE_ASSETS.includes(name)) missingCore.push(name)
      assets[name] = { present: false }
      continue
    }
    if (LANGUAGE_MODELS.includes(name)) presentLanguages.push(name)
    const { sha256, bytes } = sha256File(filePath)
    const expected = pins?.[name] ?? null
    const matchesPin = expected ? expected === sha256 : null
    if (expected && !matchesPin) {
      mismatched.push({ file: name, expected, actual: sha256 })
    }
    assets[name] = { present: true, bytes, sha256, expected, matchesPin }
  }

  let workerSupportsFileMode = false
  const workerPath = path.join(tinyDir, 'worker.js')
  if (fs.existsSync(workerPath)) {
    const workerSrc = fs.readFileSync(workerPath, 'utf8')
    workerSupportsFileMode = workerSrc.includes('tinyasr_file_new')
  }

  const legacyTarballPresent = fs.existsSync(legacyTarballPath)
  let licenseStatus = 'missing'
  if (fs.existsSync(licensePath)) {
    const text = fs.readFileSync(licensePath, 'utf8')
    if (/Apache License/i.test(text) && /Version 2\.0/i.test(text)) {
      licenseStatus = 'apache-2.0'
    } else if (/GNU GENERAL PUBLIC LICENSE|GPLv3|GPL-3/i.test(text)) {
      licenseStatus = 'legacy-gplv3'
    } else {
      licenseStatus = 'unknown'
    }
  }

  const apacheReady =
    exists &&
    missingCore.length === 0 &&
    presentLanguages.length > 0 &&
    mismatched.length === 0 &&
    workerSupportsFileMode &&
    !legacyTarballPresent &&
    licenseStatus === 'apache-2.0'

  return {
    runtimeDir: root,
    exists,
    apacheReady,
    licenseStatus,
    legacyTarballPresent,
    workerSupportsFileMode,
    presentLanguages,
    missingCore,
    mismatched,
    assets,
  }
}

function atomicCopyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.copyFileSync(src, tmp)
    fs.renameSync(tmp, dest)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function refreshAssetsModuleHashes(assetsModulePath, newHashes) {
  if (!fs.existsSync(assetsModulePath)) return false
  let src = fs.readFileSync(assetsModulePath, 'utf8')
  let changed = false
  for (const [name, digest] of Object.entries(newHashes)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(['"]${escaped}['"]\\s*:\\s*['"])([0-9a-f]{64})(['"])`, 'i')
    if (re.test(src)) {
      src = src.replace(re, `$1${digest}$3`)
      changed = true
    }
  }
  if (changed) {
    const tmp = `${assetsModulePath}.${process.pid}.tmp`
    fs.writeFileSync(tmp, src, 'utf8')
    fs.renameSync(tmp, assetsModulePath)
  }
  return changed
}

export function applyUpgrade({ runtimeDir, sourceDir, pins }) {
  if (!sourceDir) {
    throw new Error('--apply requires --source <dir> pointing to staged upstream Apache-2.0 TinyASR artifacts')
  }
  const srcRoot = path.resolve(sourceDir)
  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
    throw new Error(`Source directory not found: ${srcRoot}`)
  }

  const root = path.resolve(runtimeDir)
  const webDir = path.join(root, 'bindings', 'web')
  const tinyDir = path.join(webDir, 'build', 'tinyasr')
  const assetsModulePath = path.join(webDir, 'tinyasr-assets.mjs')
  const licensePath = path.join(root, 'TinyASR-LICENSE.txt')
  const legacyTarballPath = path.join(root, 'tinyasr-source.tar.gz')

  // Phase 1: Validate all incoming assets & SHA-256 pins BEFORE mutating target directory!
  const staged = []
  for (const name of ALL_KNOWN_ASSETS) {
    const candidate = path.join(srcRoot, name)
    if (!fs.existsSync(candidate)) {
      if (CORE_ASSETS.includes(name)) {
        throw new Error(`Missing required TinyASR asset in --source: ${name}`)
      }
      continue
    }
    const { sha256, bytes } = sha256File(candidate)
    if (pins?.[name] && pins[name] !== sha256) {
      throw new Error(`SHA-256 pin mismatch for ${name}: expected ${pins[name]}, got ${sha256}`)
    }
    if (name === 'worker.js') {
      const workerSrc = fs.readFileSync(candidate, 'utf8')
      if (!workerSrc.includes('tinyasr_file_new')) {
        throw new Error('Incoming worker.js does not expose Apache-2.0 offline file mode (tinyasr_file_new)')
      }
    }
    staged.push({ name, src: candidate, dest: path.join(tinyDir, name), sha256, bytes })
  }

  const stagedLangs = staged.filter(item => LANGUAGE_MODELS.includes(item.name))
  if (stagedLangs.length === 0) {
    throw new Error(`Expected at least one language model (${LANGUAGE_MODELS.join(' or ')}) in --source`)
  }

  // Phase 2: Copy verified assets atomically.
  const newHashes = {}
  for (const item of staged) {
    atomicCopyFile(item.src, item.dest)
    newHashes[item.name] = item.sha256
  }

  // Phase 3: Refresh SHA-256 entries inside tinyasr-assets.mjs when present.
  const assetsModuleUpdated = refreshAssetsModuleHashes(assetsModulePath, newHashes)

  // Phase 4: Remove legacy GPLv3 tinyasr-source.tar.gz archive if present.
  let removedLegacyTarball = false
  if (fs.existsSync(legacyTarballPath)) {
    fs.rmSync(legacyTarballPath, { force: true })
    removedLegacyTarball = true
  }

  // Phase 5: Write Apache-2.0 TinyASR-LICENSE.txt (prefer upstream LICENSE if verified Apache-2.0).
  const upstreamLicenseFile = path.join(srcRoot, 'LICENSE')
  let licenseText = APACHE_2_LICENSE_NOTICE
  if (fs.existsSync(upstreamLicenseFile)) {
    const candidateLicense = fs.readFileSync(upstreamLicenseFile, 'utf8')
    if (/Apache License/i.test(candidateLicense) && /Version 2\.0/i.test(candidateLicense)) {
      licenseText = candidateLicense
    }
  }
  const tmpLic = `${licensePath}.${process.pid}.tmp`
  fs.writeFileSync(tmpLic, licenseText, 'utf8')
  fs.renameSync(tmpLic, licensePath)

  const postCheck = inspectRuntime(root, newHashes)
  return {
    applied: true,
    assetsModuleUpdated,
    removedLegacyTarball,
    updatedHashes: newHashes,
    verification: postCheck,
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(USAGE)
    process.exit(0)
  }

  const pins = loadPins(opts.pinsFile)
  if (opts.mode === 'apply') {
    const result = applyUpgrade({
      runtimeDir: opts.runtimeDir,
      sourceDir: opts.sourceDir,
      pins,
    })
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.verification.apacheReady ? 0 : 1)
  }

  const report = inspectRuntime(opts.runtimeDir, pins)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`TinyASR Apache-2.0 Audit (${report.runtimeDir})`)
    console.log(`  Runtime dir exists     : ${report.exists}`)
    console.log(`  License status         : ${report.licenseStatus}`)
    console.log(`  Legacy GPLv3 tarball   : ${report.legacyTarballPresent ? 'PRESENT (remove via --apply)' : 'absent'}`)
    console.log(`  Worker type:"file" API : ${report.workerSupportsFileMode ? 'supported (tinyasr_file_new)' : 'missing / legacy'}`)
    console.log(`  Staged languages       : ${report.presentLanguages.join(', ') || 'none'}`)
    console.log(`  SHA-256 mismatches     : ${report.mismatched.length}`)
    console.log(`  Apache-2.0 ready       : ${report.apacheReady}`)
    if (!report.exists) {
      console.log('\nNote: No local speech-runtime checkout found. Checked-in repo files were NOT modified.')
      console.log('Pass --runtime-dir <path> to audit or --apply --source <dir> to upgrade a staged bundle.')
    }
  }
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
