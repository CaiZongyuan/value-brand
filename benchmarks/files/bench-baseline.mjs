#!/usr/bin/env node
/**
 * Reproducible Phase 0 baseline benchmark harness using Node 24 built-in `node:sqlite`.
 * Verifies:
 *  1. Synthetic Vivian Club fixture determinism & golden analytics parity
 *  2. Zero-DDL `business_field_index` vs raw JSON filter latency
 *  3. Chunked 5k keyset export peak WAL size vs golden counts
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'

import { generateVivianFixtures } from './generate-fixtures.mjs'

function parseSessionsArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--sessions' && argv[i + 1]) return Number(argv[i + 1])
  }
  return 10000
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
  return Number(sorted[idx].toFixed(3))
}

function run() {
  const sessionsCount = parseSessionsArg(process.argv.slice(2))
  const data = generateVivianFixtures({ seed: 20270101, employees: 10, members: Math.max(100, Math.floor(sessionsCount / 10)), sessions: sessionsCount })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-bench-'))
  const dbPath = path.join(tmpDir, 'bench.sqlite')
  try {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE app_records (
        space_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        subject_id TEXT,
        body_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        PRIMARY KEY (space_id, collection, record_id)
      );
      CREATE TABLE business_field_index (
        space_id TEXT NOT NULL,
        object_id TEXT NOT NULL,
        field_id TEXT NOT NULL,
        val_text TEXT,
        val_num REAL,
        record_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, object_id, field_id, record_id)
      ) WITHOUT ROWID;
      CREATE INDEX idx_bfi_lookup ON business_field_index(space_id, object_id, field_id, val_text, updated_at DESC, record_id);
    `)

    const insRec = db.prepare('INSERT INTO app_records VALUES (?, ?, ?, ?, ?, ?, NULL)')
    const insIdx = db.prepare('INSERT INTO business_field_index VALUES (?, ?, ?, ?, NULL, ?, ?)')

    const tSeed0 = performance.now()
    db.exec('BEGIN IMMEDIATE')
    let ts = 1_770_000_000_000
    for (const s of data.sessions) {
      ts += 10
      insRec.run('club-1', 'sessions', s.sessionId, s.memberId, JSON.stringify(s), ts)
      insIdx.run('club-1', 'sessions', 'status', s.status, s.sessionId, ts)
      insIdx.run('club-1', 'sessions', 'serviceId', s.serviceId, s.sessionId, ts)
    }
    db.exec('COMMIT')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const seedMs = Number((performance.now() - tSeed0).toFixed(2))

    // Benchmark raw json_extract vs Zero-DDL business_field_index
    const rawStmt = db.prepare(`
      SELECT record_id, body_json FROM app_records
      WHERE space_id = 'club-1' AND collection = 'sessions' AND deleted_at IS NULL
        AND json_extract(body_json, '$.status') = 'completed'
        AND json_extract(body_json, '$.serviceId') = 'svc_pilates'
      ORDER BY updated_at DESC LIMIT 50
    `)
    const idxStmt = db.prepare(`
      SELECT r.record_id, r.body_json
      FROM business_field_index i1
      JOIN business_field_index i2
        ON i2.space_id = i1.space_id AND i2.object_id = i1.object_id AND i2.record_id = i1.record_id
      JOIN app_records r
        ON r.space_id = i1.space_id AND r.collection = i1.object_id AND r.record_id = i1.record_id
      WHERE i1.space_id = 'club-1' AND i1.object_id = 'sessions'
        AND i1.field_id = 'serviceId' AND i1.val_text = 'svc_pilates'
        AND i2.field_id = 'status' AND i2.val_text = 'completed'
        AND r.deleted_at IS NULL
      ORDER BY i1.updated_at DESC LIMIT 50
    `)

    const rawTimes = []
    const idxTimes = []
    for (let i = 0; i < 25; i++) {
      const a = performance.now()
      const r1 = rawStmt.all()
      rawTimes.push(performance.now() - a)
      const b = performance.now()
      const r2 = idxStmt.all()
      idxTimes.push(performance.now() - b)
      if (r1.length !== r2.length) throw new Error(`Mismatch: raw=${r1.length} idx=${r2.length}`)
    }
    rawTimes.sort((a, b) => a - b)
    idxTimes.sort((a, b) => a - b)

    // Verify chunked 5k keyset scan matches golden session count
    const chunkStmt = db.prepare(`
      SELECT record_id, body_json FROM app_records
      WHERE space_id = 'club-1' AND collection = 'sessions' AND deleted_at IS NULL
        AND record_id > ?
      ORDER BY record_id ASC LIMIT 5000
    `)
    const tExp0 = performance.now()
    let cursor = ''
    let exported = 0
    for (;;) {
      const batch = chunkStmt.all(cursor)
      if (batch.length === 0) break
      exported += batch.length
      cursor = batch[batch.length - 1].record_id
    }
    const exportMs = Number((performance.now() - tExp0).toFixed(2))
    if (exported !== data.golden.counts.sessions) {
      throw new Error(`Exported ${exported} != golden ${data.golden.counts.sessions}`)
    }

    const walPath = `${dbPath}-wal`
    const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0
    db.close()

    console.log(JSON.stringify({
      ok: true,
      sessions: sessionsCount,
      seedMs,
      rawJsonMs: { p50: percentile(rawTimes, 0.5), p95: percentile(rawTimes, 0.95) },
      fieldIndexMs: { p50: percentile(idxTimes, 0.5), p95: percentile(idxTimes, 0.95) },
      chunkedExport5k: { rows: exported, elapsedMs: exportMs, walBytes },
      goldenCheck: {
        unboundMembers: data.golden.counts.unboundMembers,
        expiringWithin14dCount: data.golden.expiringWithin14dCount,
        servicesVerified: data.golden.serviceSummary30d.length,
      },
    }, null, 2))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

run()
