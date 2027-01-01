import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'

const app = join(import.meta.dirname, 'App')
const storeSource = readFileSync(join(app, 'AppDataStore.swift'), 'utf8')
const pluginSource = readFileSync(join(app, 'FiolyAppDataPlugin.swift'), 'utf8')
const appSwift = readFileSync(join(app, 'App.swift'), 'utf8')

test('iOS registers FiolyAppDataPlugin and stores fioly-apps.db in no-backup Application Support', () => {
  expect(appSwift).toContain('registerPluginInstance(FiolyAppDataPlugin())')
  expect(pluginSource).toContain('let jsName = "FiolyAppData"')
  expect(pluginSource).toContain('isExcludedFromBackup = true')
  expect(pluginSource).toContain('FileProtectionType.complete')
  expect(pluginSource).toContain('fioly-apps.db')

  for (const method of [
    'putRelease', 'getRelease',
    'putInstallation', 'getInstallation', 'listInstallations', 'deleteInstallation',
    'getRecord', 'putRecord', 'deleteRecord', 'listRecords', 'batchWrite',
    'listChanges', 'enqueueOutbox', 'peekOutbox', 'ackOutbox', 'failOutbox',
    'getPartition', 'stashRevoked', 'restorePartition', 'wipeDeleted',
  ]) {
    expect(pluginSource).toContain(`CAPPluginMethod(name: "${method}", returnType: CAPPluginReturnPromise)`)
    expect(pluginSource).toContain(`@objc func ${method}(_ call: CAPPluginCall)`)
  }
})

test('AppDataStore.swift configures WAL + NORMAL + foreign_keys=ON + busy_timeout=5000 and full schema', () => {
  expect(storeSource).toContain('PRAGMA journal_mode = WAL;')
  expect(storeSource).toContain('PRAGMA synchronous = NORMAL;')
  expect(storeSource).toContain('PRAGMA foreign_keys = ON;')
  expect(storeSource).toContain('PRAGMA busy_timeout = 5000;')
  expect(storeSource).toContain('sqlite3_busy_timeout(handle, 5000)')

  for (const table of [
    'app_partitions',
    'app_releases',
    'app_installations',
    'app_records',
    'app_changes',
    'app_outbox',
  ]) {
    expect(storeSource).toContain(`CREATE TABLE IF NOT EXISTS ${table}`)
  }

  // CAS optimistic concurrency, immutable release SHA-256 verification, and C12 stash/wipe semantics.
  expect(storeSource).toContain('SHA256.hash')
  expect(storeSource).toContain('IMMUTABLE_RELEASE_CONFLICT')
  expect(storeSource).toContain('PARTITION_STASHED')
  expect(storeSource).toContain('func stashRevoked(')
  expect(storeSource).toContain('func restorePartition(')
  expect(storeSource).toContain('func wipeDeleted(')
  expect(storeSource).toContain('BEGIN IMMEDIATE')
})
