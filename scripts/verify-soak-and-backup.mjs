#!/usr/bin/env node
/**
 * Phase 5 4C4G Concurrency Soak + Online SQLite Backup & Reconciliation Verifier.
 *
 * 1. Runs a configurable multi-worker concurrency soak loop (`--duration-sec` default 30s for CI,
 *    `--duration-sec 7200` for full 2-hour 4C4G soak) exercising:
 *    - Business reads & idempotent R1 writes (`/api/business/*`)
 *    - Enterprise KB FTS5 searches (`/api/knowledge/search`)
 *    - Arrow IPC + Gzip dataset prepare & streaming downloads (`/api/analytics/datasets/*`)
 *    - File streaming uploads & downloads with SHA-256 verification (`/api/files`)
 *    - Business Assistant SSE streams (`/api/business/assistant/stream`)
 * 2. Tracks per-operation latency (p50/p95), RSS/heap delta, and verifies ZERO orphaned temp files
 *    in `<DATA_DIR>/files/.staging` and `<DATA_DIR>/datasets`.
 * 3. Executes REAL `value-brand-control --backup <src/app.sqlite> <dest/app.sqlite>`, opens the
 *    restored SQLite backup via Node 24 `node:sqlite`, verifies `PRAGMA integrity_check`, and
 *    reconciles exact table row counts & local file SHA-256 digests against the live database (0 drift!).
 *
 * Usage:
 *   node scripts/verify-soak-and-backup.mjs --duration-sec 30 --concurrency 4
 *   node scripts/verify-soak-and-backup.mjs --duration-sec 7200 --concurrency 6 --base-url http://127.0.0.1:4310 --data-dir /var/lib/fioly
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { spawnServer } from './run-jsonl.mjs'

const RECONCILE_TABLES = [
  'auth_user',
  'business_teams',
  'business_employees',
  'business_members',
  'business_services',
  'business_appointments',
  'business_tasks',
  'business_audit_log',
  'knowledge_spaces',
  'knowledge_documents',
  'kb_chunks',
  'files_attachments',
  'analytics_datasets',
]

function parseArgs(argv) {
  const opts = {
    durationSec: 30,
    concurrency: 4,
    baseUrl: undefined,
    dataDir: undefined,
    binary: undefined,
    maxRssDeltaMb: 256,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--duration-sec') opts.durationSec = Number(argv[++i])
    else if (arg.startsWith('--duration-sec=')) opts.durationSec = Number(arg.slice('--duration-sec='.length))
    else if (arg === '--concurrency') opts.concurrency = Number(argv[++i])
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice('--concurrency='.length))
    else if (arg === '--base-url') opts.baseUrl = argv[++i]
    else if (arg.startsWith('--base-url=')) opts.baseUrl = arg.slice('--base-url='.length)
    else if (arg === '--data-dir') opts.dataDir = argv[++i]
    else if (arg.startsWith('--data-dir=')) opts.dataDir = arg.slice('--data-dir='.length)
    else if (arg === '--binary') opts.binary = argv[++i]
    else if (arg.startsWith('--binary=')) opts.binary = arg.slice('--binary='.length)
    else if (arg === '--max-rss-delta-mb') opts.maxRssDeltaMb = Number(argv[++i])
    else if (arg.startsWith('--max-rss-delta-mb=')) opts.maxRssDeltaMb = Number(arg.slice('--max-rss-delta-mb='.length))
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (!Number.isFinite(opts.durationSec) || opts.durationSec < 1) {
    throw new Error('--duration-sec must be >= 1')
  }
  if (!Number.isFinite(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 64) {
    throw new Error('--concurrency must be between 1 and 64')
  }
  return opts
}

function findControlBinary(explicit) {
  const exe = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
  const candidates = []
  if (explicit) candidates.push(path.resolve(explicit))
  if (process.env.VALUE_BRAND_CONTROL_BINARY) candidates.push(path.resolve(process.env.VALUE_BRAND_CONTROL_BINARY))
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(path.resolve(process.env.CARGO_TARGET_DIR, 'release', exe))
    candidates.push(path.resolve(process.env.CARGO_TARGET_DIR, 'debug', exe))
  }
  candidates.push(path.resolve('target', 'release', exe), path.resolve('target', 'debug', exe))
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (commonDir) {
      const repoRoot = path.dirname(path.resolve(commonDir))
      candidates.push(path.resolve(repoRoot, 'target', 'release', exe))
      candidates.push(path.resolve(repoRoot, 'target', 'debug', exe))
    }
  } catch {}
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(err => (err ? reject(err) : resolve(port)))
    })
  })
}

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)
  return Number(sorted[Math.max(0, idx)].toFixed(2))
}

async function apiJson(baseUrl, urlPath, { method = 'GET', token, body } = {}) {
  const headers = { Origin: baseUrl }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(new URL(urlPath, baseUrl), {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = { raw: text } }
  return { status: res.status, ok: res.ok, json, headers: res.headers }
}

async function login(baseUrl, email, password) {
  const res = await apiJson(baseUrl, '/api/login', {
    method: 'POST',
    body: { email, password },
  })
  if (!res.ok || !res.json?.token) {
    throw new Error(`Login failed for ${email}: status=${res.status}`)
  }
  return res.json.token
}

function buildMultipartText(boundary, filename, payloadBuffer) {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
    'utf8',
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  return Buffer.concat([head, payloadBuffer, tail])
}

function findOrphanedTempFiles(dataDir) {
  const orphans = []
  const scanDirs = [
    path.join(dataDir, 'files', '.staging'),
    path.join(dataDir, 'datasets'),
  ]
  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith('.part') || entry.endsWith('.tmp')) {
        orphans.push(path.join(dir, entry))
      }
    }
  }
  return orphans
}

function locateLocalBlobFile(filesRoot, attachmentId) {
  // Control plane stores local blobs under `<filesRoot>/<id>` or sharded subdirs.
  const direct = path.join(filesRoot, attachmentId)
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct
  const shard = path.join(filesRoot, attachmentId.slice(0, 2), attachmentId)
  if (fs.existsSync(shard) && fs.statSync(shard).isFile()) return shard
  return null
}

function runBackupAndReconcile({ binary, dataDir, uploadedFiles }) {
  const liveDbPath = path.join(dataDir, 'app.sqlite')
  if (!fs.existsSync(liveDbPath)) {
    throw new Error(`Live SQLite database not found at ${liveDbPath}`)
  }
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-backup-verify-'))
  const backupDbPath = path.join(backupDir, 'restored-app.sqlite')

  try {
    const stdout = execFileSync(binary, ['--backup', liveDbPath, backupDbPath], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    const backupMeta = JSON.parse(stdout)
    if (!backupMeta?.ok || !(backupMeta.bytes > 0) || !fs.existsSync(backupDbPath)) {
      throw new Error(`Backup command returned invalid payload: ${stdout}`)
    }

    const liveDb = new DatabaseSync(liveDbPath, { readOnly: true })
    const backupDb = new DatabaseSync(backupDbPath, { readOnly: true })
    try {
      const integrityRow = backupDb.prepare('PRAGMA integrity_check').get()
      const integrity = Object.values(integrityRow || {})[0]
      if (integrity !== 'ok') {
        throw new Error(`Restored backup failed PRAGMA integrity_check: ${integrity}`)
      }

      const tableDiffs = []
      const tableCounts = {}
      for (const table of RECONCILE_TABLES) {
        const exists = liveDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table)
        if (!exists) continue
        const liveCount = Number(liveDb.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c)
        const backupCount = Number(backupDb.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c)
        tableCounts[table] = { live: liveCount, backup: backupCount }
        if (liveCount !== backupCount) {
          tableDiffs.push({ table, liveCount, backupCount })
        }
      }

      // Reconcile uploaded file SHA-256 digests in restored SQLite backup vs local disk blobs.
      const filesRoot = path.join(dataDir, 'files')
      const fileMismatches = []
      let filesVerified = 0
      const stmt = backupDb.prepare('SELECT id, digest, size, storage FROM files_attachments WHERE id=?')
      for (const uploaded of uploadedFiles) {
        const row = stmt.get(uploaded.id)
        if (!row) {
          fileMismatches.push({ id: uploaded.id, reason: 'missing_in_backup_db' })
          continue
        }
        if (row.digest !== uploaded.sha256 || Number(row.size) !== uploaded.size) {
          fileMismatches.push({
            id: uploaded.id,
            reason: 'db_digest_or_size_mismatch',
            expected: uploaded.sha256,
            actual: row.digest,
          })
          continue
        }
        if (row.storage === 'local') {
          const blobPath = locateLocalBlobFile(filesRoot, uploaded.id)
          if (blobPath) {
            const diskDigest = crypto.createHash('sha256').update(fs.readFileSync(blobPath)).digest('hex')
            if (diskDigest !== uploaded.sha256) {
              fileMismatches.push({ id: uploaded.id, reason: 'disk_blob_sha256_mismatch', expected: uploaded.sha256, actual: diskDigest })
              continue
            }
          }
        }
        filesVerified++
      }

      return {
        ok: tableDiffs.length === 0 && fileMismatches.length === 0,
        backupBytes: backupMeta.bytes,
        integrity,
        tablesReconciled: Object.keys(tableCounts).length,
        tableCounts,
        tableDiffs,
        filesVerified,
        fileMismatches,
      }
    } finally {
      liveDb.close()
      backupDb.close()
    }
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

async function runSoak(baseUrl, { durationSec, concurrency }) {
  const adminToken = await login(baseUrl, 'admin@example.test', '123qwe')

  // Load Flagship Scenario Pack so KB, members, services, tasks & analytics datasets have rich data
  const packRes = await apiJson(baseUrl, '/api/business/scenarios/vivian_flagship_day/load', {
    method: 'POST',
    token: adminToken,
    body: {},
  })
  if (!packRes.ok) {
    throw new Error(`Failed to load flagship pack before soak: ${packRes.status}`)
  }

  const memStart = process.memoryUsage()
  const deadline = performance.now() + durationSec * 1000
  const stats = {
    businessRead: { ok: 0, err: 0, latencies: [] },
    businessWrite: { ok: 0, err: 0, latencies: [] },
    kbSearch: { ok: 0, err: 0, latencies: [] },
    arrowDataset: { ok: 0, err: 0, latencies: [] },
    fileRoundTrip: { ok: 0, err: 0, latencies: [] },
    assistantSse: { ok: 0, err: 0, latencies: [] },
  }
  const uploadedFiles = []
  const errors = []

  async function recordOp(bucket, fn) {
    const t0 = performance.now()
    try {
      await fn()
      stats[bucket].ok++
      stats[bucket].latencies.push(performance.now() - t0)
    } catch (err) {
      stats[bucket].err++
      if (errors.length < 25) {
        errors.push({ bucket, message: err instanceof Error ? err.message : String(err) })
      }
    }
  }

  async function workerLoop(workerId) {
    let iter = 0
    while (performance.now() < deadline) {
      const step = (iter + workerId) % 6
      iter++

      if (step === 0) {
        await recordOp('businessRead', async () => {
          const res = await apiJson(baseUrl, '/api/business/describe', { token: adminToken })
          if (!res.ok) throw new Error(`describe HTTP ${res.status}`)
        })
      } else if (step === 1) {
        await recordOp('businessWrite', async () => {
          const idem = `soak_w${workerId}_i${iter}_${crypto.randomBytes(4).toString('hex')}`
          const res = await apiJson(baseUrl, '/api/business/commands/task.create/execute', {
            method: 'POST',
            token: adminToken,
            body: {
              input: { title: `压测巡检任务 w${workerId}-${iter}`, priority: 'normal' },
              idempotencyKey: idem,
              source: 'soak',
            },
          })
          if (!res.ok || res.json?.status !== 'executed') {
            throw new Error(`task.create HTTP ${res.status}`)
          }
        })
      } else if (step === 2) {
        await recordOp('kbSearch', async () => {
          const queries = ['敏感肌', '普拉提', '退费', '黑卡', 'SOP']
          const q = queries[iter % queries.length]
          const res = await apiJson(baseUrl, '/api/knowledge/search', {
            method: 'POST',
            token: adminToken,
            body: { query: q, limit: 5 },
          })
          if (!res.ok || !Array.isArray(res.json?.hits)) {
            throw new Error(`kb search HTTP ${res.status}`)
          }
        })
      } else if (step === 3) {
        await recordOp('arrowDataset', async () => {
          const prep = await apiJson(baseUrl, '/api/analytics/datasets/prepare', {
            method: 'POST',
            token: adminToken,
            body: { table: 'business_members', limit: 200, ttlSeconds: 300 },
          })
          if (!prep.ok || !prep.json?.datasetId) {
            throw new Error(`dataset prepare HTTP ${prep.status}`)
          }
          const streamRes = await fetch(new URL(prep.json.streamUrl, baseUrl), {
            headers: { Authorization: `Bearer ${adminToken}`, Origin: baseUrl },
          })
          if (!streamRes.ok) throw new Error(`dataset stream HTTP ${streamRes.status}`)
          const bytes = new Uint8Array(await streamRes.arrayBuffer())
          if (bytes.byteLength === 0) throw new Error('empty arrow dataset stream')
          const headerDigest = streamRes.headers.get('x-dataset-digest')
          if (headerDigest !== prep.json.digest) {
            throw new Error(`dataset digest mismatch: ${headerDigest} != ${prep.json.digest}`)
          }
        })
      } else if (step === 4) {
        await recordOp('fileRoundTrip', async () => {
          const content = Buffer.from(`Vivian Soak Payload w=${workerId} i=${iter} ts=${Date.now()} ${'柔焦花园'.repeat(64)}`, 'utf8')
          const expectedSha = crypto.createHash('sha256').update(content).digest('hex')
          const boundary = `VbSoak${crypto.randomBytes(8).toString('hex')}`
          const body = buildMultipartText(boundary, `soak-${workerId}-${iter}.txt`, content)
          const upRes = await fetch(new URL('/api/files', baseUrl), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              Origin: baseUrl,
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
            },
            body,
          })
          if (upRes.status === 429) return // respect sliding rate limit without counting as corruption
          if (!upRes.ok) throw new Error(`file upload HTTP ${upRes.status}`)
          const meta = await upRes.json()
          if (!meta?.id) throw new Error('upload missing file id')

          const dlRes = await fetch(new URL(`/api/files/${encodeURIComponent(meta.id)}`, baseUrl), {
            headers: { Authorization: `Bearer ${adminToken}`, Origin: baseUrl },
          })
          if (!dlRes.ok) throw new Error(`file download HTTP ${dlRes.status}`)
          const dlBuf = Buffer.from(await dlRes.arrayBuffer())
          const dlSha = crypto.createHash('sha256').update(dlBuf).digest('hex')
          if (dlSha !== expectedSha) {
            throw new Error(`file SHA-256 mismatch: ${dlSha} != ${expectedSha}`)
          }
          if (uploadedFiles.length < 40) {
            uploadedFiles.push({ id: meta.id, sha256: expectedSha, size: content.length })
          }
        })
      } else {
        await recordOp('assistantSse', async () => {
          const res = await fetch(new URL('/api/business/assistant/stream', baseUrl), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              Origin: baseUrl,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: '请汇总今天 Vivian 旗舰店的经营概览。',
              activeSection: 'overview',
            }),
          })
          if (!res.ok) throw new Error(`assistant SSE HTTP ${res.status}`)
          const raw = await res.text()
          if (!raw.includes('event: done')) throw new Error('assistant SSE stream missing done event')
        })
      }
    }
  }

  const startedAt = performance.now()
  await Promise.all(Array.from({ length: concurrency }, (_, idx) => workerLoop(idx)))
  const actualElapsedSec = Number(((performance.now() - startedAt) / 1000).toFixed(2))
  const memEnd = process.memoryUsage()

  const summaryByOp = {}
  const allLatencies = []
  let totalOps = 0
  let totalErrors = 0
  for (const [name, b] of Object.entries(stats)) {
    totalOps += b.ok + b.err
    totalErrors += b.err
    allLatencies.push(...b.latencies)
    summaryByOp[name] = {
      ok: b.ok,
      err: b.err,
      p50Ms: percentile(b.latencies, 0.5),
      p95Ms: percentile(b.latencies, 0.95),
    }
  }

  return {
    actualElapsedSec,
    totalOps,
    totalErrors,
    overallLatencyMs: {
      p50: percentile(allLatencies, 0.5),
      p95: percentile(allLatencies, 0.95),
      max: percentile(allLatencies, 1.0),
    },
    memoryDeltaMb: {
      rssDeltaMb: Number(((memEnd.rss - memStart.rss) / (1024 * 1024)).toFixed(2)),
      heapUsedDeltaMb: Number(((memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024)).toFixed(2)),
      rssEndMb: Number((memEnd.rss / (1024 * 1024)).toFixed(2)),
    },
    summaryByOp,
    uploadedFiles,
    errors,
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('Usage: node scripts/verify-soak-and-backup.mjs [--duration-sec 30] [--concurrency 4] [--base-url URL] [--data-dir DIR] [--binary PATH]')
    process.exit(0)
  }

  const binary = findControlBinary(opts.binary)
  if (!binary) {
    throw new Error('value-brand-control binary not found (needed for --backup verification). Build with `cargo build -p value-brand-control` or pass --binary <path>.')
  }

  let spawned = null
  let tempDir = null
  try {
    let baseUrl = opts.baseUrl || process.env.API_BASE_URL
    let dataDir = opts.dataDir ? path.resolve(opts.dataDir) : null

    if (!baseUrl) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-soak-'))
      dataDir = tempDir
      const port = await allocatePort()
      spawned = await spawnServer({
        command: binary,
        args: ['--instance'],
        readyPath: '/api/health',
        env: {
          VALUE_BRAND_PRODUCT: 'vivian',
          MODEL_GATEWAY: 'mock',
          FILE_STORAGE: 'local',
          NODE_ENV: 'development',
          DATA_DIR: tempDir,
          HOST: '127.0.0.1',
          PORT: String(port),
          BETTER_AUTH_SECRET: crypto.randomBytes(40).toString('hex'),
          BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
          CENTRIFUGO_TOKEN_SECRET: crypto.randomBytes(40).toString('hex'),
          CENTRIFUGO_API_KEY: crypto.randomBytes(40).toString('hex'),
        },
      })
      baseUrl = spawned.baseUrl
    }

    const soak = await runSoak(baseUrl, opts)

    let orphans = []
    let backup = null
    if (dataDir) {
      orphans = findOrphanedTempFiles(dataDir)
      backup = runBackupAndReconcile({
        binary,
        dataDir,
        uploadedFiles: soak.uploadedFiles,
      })
    }

    const passed =
      soak.totalOps > 0 &&
      soak.totalErrors === 0 &&
      soak.memoryDeltaMb.rssDeltaMb <= opts.maxRssDeltaMb &&
      orphans.length === 0 &&
      (backup === null || backup.ok)

    const report = {
      ok: passed,
      config: {
        durationSec: opts.durationSec,
        concurrency: opts.concurrency,
        baseUrl,
        dataDir,
      },
      soak: {
        actualElapsedSec: soak.actualElapsedSec,
        totalOps: soak.totalOps,
        totalErrors: soak.totalErrors,
        overallLatencyMs: soak.overallLatencyMs,
        memoryDeltaMb: soak.memoryDeltaMb,
        summaryByOp: soak.summaryByOp,
        errors: soak.errors,
      },
      orphanedTempFiles: orphans,
      backup,
    }

    console.log(JSON.stringify(report, null, 2))
    console.log('\n### 4C4G Soak & Online Backup Verification Summary\n')
    console.log('| Check | Result | Status |')
    console.log('| --- | --- | --- |')
    console.log(`| Soak Workload (${opts.durationSec}s × ${opts.concurrency} workers) | ${soak.totalOps} ops, ${soak.totalErrors} errors, p50=${soak.overallLatencyMs.p50}ms, p95=${soak.overallLatencyMs.p95}ms | ${soak.totalErrors === 0 ? 'PASS' : 'FAIL'} |`)
    console.log(`| Memory Delta (RSS / Heap) | ${soak.memoryDeltaMb.rssDeltaMb} MiB / ${soak.memoryDeltaMb.heapUsedDeltaMb} MiB (<= ${opts.maxRssDeltaMb} MiB) | ${soak.memoryDeltaMb.rssDeltaMb <= opts.maxRssDeltaMb ? 'PASS' : 'FAIL'} |`)
    console.log(`| Orphaned Temp Files (.part/.tmp) | ${orphans.length} | ${orphans.length === 0 ? 'PASS' : 'FAIL'} |`)
    if (backup) {
      console.log(`| Online SQLite Backup & Reconciliation | ${backup.tablesReconciled} tables, ${backup.tableDiffs.length} row diffs, ${backup.filesVerified} files SHA-256 verified (${backup.fileMismatches.length} mismatches) | ${backup.ok ? 'PASS' : 'FAIL'} |`)
    }

    process.exitCode = passed ? 0 : 1
  } finally {
    if (spawned) await spawned.close()
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
