import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const DUCKDB_VERSION = 'v1.5.4'
const EXT_URL = `https://extensions.duckdb.org/${DUCKDB_VERSION}/wasm_eh/json.duckdb_extension.wasm`
const EXPECTED_SHA256 = '993b19f7929cc305b2529c548f2842e8e7a5b112d1c88f31c84798b51901ca16'
const target = join(repoRoot, '.cache', 'duckdb', 'extensions', DUCKDB_VERSION, 'wasm_eh', 'json.duckdb_extension.wasm')

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

if (existsSync(target) && sha256(readFileSync(target)) === EXPECTED_SHA256) {
  console.log(`stage-duckdb-ext: cached ${target} verified (${EXPECTED_SHA256.slice(0, 12)})`)
  process.exit(0)
}

mkdirSync(dirname(target), { recursive: true })
console.log(`stage-duckdb-ext: downloading ${EXT_URL}`)
const response = await fetch(EXT_URL, { redirect: 'follow' })
if (!response.ok) {
  throw new Error(`stage-duckdb-ext: HTTP ${response.status} fetching ${EXT_URL}`)
}
const wasm = Buffer.from(await response.arrayBuffer())
const actual = sha256(wasm)
if (actual !== EXPECTED_SHA256) {
  throw new Error(`stage-duckdb-ext: SHA-256 mismatch (expected ${EXPECTED_SHA256}, got ${actual})`)
}
const tmp = `${target}.${randomUUID()}.tmp`
try {
  writeFileSync(tmp, wasm)
  renameSync(tmp, target)
} finally {
  rmSync(tmp, { force: true })
}
console.log(`stage-duckdb-ext: staged ${target} (${wasm.length} bytes, sha256=${actual.slice(0, 12)})`)
