import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeEach } from 'vitest'
import { z } from 'zod'
import { createManualClock } from '../src/demos/core/clock.ts'
import { DemoMachine } from '../src/demos/core/machine.ts'
import {
  DEMO_STORAGE_PREFIX,
  clearAllDemoStorage,
  readDemoStorage,
  writeDemoStorage,
} from '../src/demos/core/storage.ts'
import { CAPABILITY_CLAIMS } from '../src/data/claims.ts'
import { KYOTO_SCENARIOS, seedChecklistItems } from '../src/demos/fixtures/d2-kyoto.ts'
import { D3_PRIVATE_NOTE } from '../src/demos/fixtures/d3-dataspace.ts'
import { scanValueForSecrets } from '../../../packages/app-sync/scrubber.ts'
import { daylightForHour, GARDEN_LIGHTS } from '../../../packages/garden/scenes.ts'
import { getLocale, setLocale } from '../../../packages/ui/i18n.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..', '..')

describe('Fioly Website Demo Runtime & Provenance Invariants', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('runs deterministic DemoMachine transitions with ManualClock and cancels stale timers on rapid restart', () => {
    const clock = createManualClock()
    const machine = new DemoMachine({ count: 0 }, { clock })

    const t1 = machine.beginRun({ count: 1 }, 'running')
    machine.scheduleInRun(t1, 500, () => machine.transition('result', { domain: { count: 99 } }))

    // Rapid second trigger invalidates runToken t1 before 500ms elapses
    const t2 = machine.beginRun({ count: 2 }, 'running')
    machine.scheduleInRun(t2, 300, () => machine.transition('result', { domain: { count: 42 } }))

    clock.advance(600)
    expect(machine.getState().phase).toBe('result')
    expect(machine.getState().domain.count).toBe(42)
    expect(clock.pendingCount()).toBe(0)

    machine.transition('saved', { persisted: true })
    expect(machine.getState().phase).toBe('saved')
    machine.transition('idle')
    expect(machine.getState().phase).toBe('idle')
    machine.dispose()
  })

  it('isolates demo storage strictly to fioly_demo_v1:* and never touches vb-* keys', () => {
    window.localStorage.setItem('vb-session', '{"real":true}')
    window.localStorage.setItem('vb-locale', 'zh-CN')

    const schema = z.strictObject({ v: z.literal(1), value: z.string() })
    expect(writeDemoStorage('test-key', { v: 1, value: 'kyoto' })).toBe(true)
    expect(window.localStorage.getItem(`${DEMO_STORAGE_PREFIX}test-key`)).toBeTruthy()
    expect(readDemoStorage('test-key', schema)).toEqual({ v: 1, value: 'kyoto' })

    // Site locale override with persist: false never mutates vb-locale
    setLocale('en', { persist: false })
    expect(getLocale()).toBe('en')
    expect(window.localStorage.getItem('vb-locale')).toBe('zh-CN')

    clearAllDemoStorage()
    expect(readDemoStorage('test-key', schema)).toBeNull()
    expect(window.localStorage.getItem('vb-session')).toBe('{"real":true}')
  })

  it('verifies every CapabilityClaim sourceRef exists in the repository', () => {
    for (const claim of CAPABILITY_CLAIMS) {
      const target = path.join(repoRoot, claim.sourceRef)
      expect(fs.existsSync(target), `Missing sourceRef file for ${claim.claimId}: ${claim.sourceRef}`).toBe(true)
    }
  })

  it('parses Kyoto markdown fixture through real extractChecklist and catches D3 secret with real scrubber', () => {
    const enItems = seedChecklistItems(KYOTO_SCENARIOS[0], 'en')
    const zhItems = seedChecklistItems(KYOTO_SCENARIOS[0], 'zh-CN')
    expect(enItems.length).toBeGreaterThanOrEqual(6)
    expect(zhItems.length).toBe(enItems.length)
    expect(enItems.filter((i) => i.checked).length).toBe(2)

    const findings = scanValueForSecrets(D3_PRIVATE_NOTE.syntheticSecretRecord, { location: 'personal_note' })
    expect(findings.length).toBeGreaterThan(0)
  })

  it('maps 4 daylight phases consistently via shared packages/garden/scenes.ts', () => {
    expect(GARDEN_LIGHTS.map((l) => l.id)).toEqual(['morning', 'golden', 'dusk', 'night'])
    expect(daylightForHour(9)).toBe('morning')
    expect(daylightForHour(16)).toBe('golden')
    expect(daylightForHour(19)).toBe('dusk')
    expect(daylightForHour(23)).toBe('night')
    expect(daylightForHour(9, true)).toBe('night')
  })
})
