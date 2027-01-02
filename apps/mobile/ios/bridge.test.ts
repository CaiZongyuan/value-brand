// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import {
  confirmCscapNative, delegateHeavySqlToDesktop, onNotification, platform, readSession,
  saveAttachment, saveSession, showNotification, synthesizeOnDevice, updateAppearance, writeCalendar,
} from '../bridge'

const native = vi.hoisted(() => ({
  available: new Set<string>(['FiolyPush']),
  ValueBrand: {
    readSession: vi.fn(), saveSession: vi.fn(), updateAppearance: vi.fn(async () => {}),
    requestNotifications: vi.fn(), showNotification: vi.fn(), takeNotification: vi.fn(), addListener: vi.fn(),
  },
  ValueBrandDocuments: { saveAttachment: vi.fn() },
  ValueBrandCalendar: { writeCalendar: vi.fn() },
  ValueBrandApproval: { confirmCscap: vi.fn() },
  ValueBrandBusiness: { delegateHeavySql: vi.fn() },
  ValueBrandSpeech: { synthesizeLocal: vi.fn() },
  FiolyPush: { status: vi.fn(), addListener: vi.fn() },
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios', isPluginAvailable: (name: string) => native.available.has(name) },
  registerPlugin: (name: Exclude<keyof typeof native, 'available'>) => native[name],
}))

test('iOS uses the host session, theme and attachment APIs', async () => {
  expect(platform).toBe('ios')
  const host = native.ValueBrand
  host.readSession.mockResolvedValueOnce({ value: 'session' }).mockResolvedValueOnce({})
  expect(await readSession()).toBe('session')
  await saveSession(null)
  expect(host.saveSession).toHaveBeenCalledWith({ value: null })
  expect(await readSession()).toBeNull()
  updateAppearance(true, '#22211f')
  expect(host.updateAppearance).toHaveBeenCalledWith({ dark: true, background: '#22211f' })
  await saveAttachment(new Blob(['hello']), '资料.txt')
  expect(native.ValueBrandDocuments.saveAttachment).toHaveBeenCalledWith({ name: '资料.txt', data: 'aGVsbG8=' })
})

test('iOS drains a cold notification and drops a late callback after logout', async () => {
  const host = native.ValueBrand
  const remove = vi.fn()
  host.addListener.mockResolvedValue({ remove })
  host.takeNotification.mockResolvedValueOnce({ roomId: 'cold' })
  host.showNotification.mockResolvedValue({ shown: true })
  const open = vi.fn()
  const unsubscribe = onNotification(open)
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith('cold'))
  expect(host.requestNotifications).toHaveBeenCalledOnce()
  expect(await showNotification('another')).toBe(true)
  expect(host.showNotification).toHaveBeenCalledWith({ roomId: 'another', locale: 'zh-CN' })
  host.takeNotification.mockResolvedValueOnce({ roomId: 'previous-account' })
  host.addListener.mock.calls[0][1]()
  unsubscribe()
  await Promise.resolve()
  expect(remove).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledTimes(1)
})

test('iOS waits for APNs, registers a rotated token and routes a tap through the host listener', async () => {
  const owner = { server: 'https://example.test', serverId: 'instance', userId: 'alice' }
  const generation = crypto.randomUUID()
  const api = vi.fn().mockResolvedValue(undefined)
  const open = vi.fn()
  const active = vi.fn()
  const host = native.ValueBrand
  const push = native.FiolyPush
  host.addListener.mockResolvedValue({ remove: async () => {} })
  host.takeNotification.mockResolvedValueOnce({})
  push.addListener.mockResolvedValue({ remove: async () => {} })
  push.status.mockResolvedValueOnce({ enabled: true })
  const unsubscribe = onNotification(open, { ...owner, api, platforms: ['ios'] }, active)
  try {
    await vi.waitFor(() => expect(push.status).toHaveBeenCalledWith(owner))
    expect(api).not.toHaveBeenCalled()
    const [event, changed] = push.addListener.mock.calls[0]
    expect(event).toBe('changed')
    for (const token of ['ab'.repeat(32), 'fe'.repeat(32)]) {
      push.status.mockResolvedValueOnce({ enabled: true, generation, token })
      changed()
      await vi.waitFor(() => expect(api).toHaveBeenLastCalledWith('/api/mobile/push', expect.objectContaining({
        method: 'PUT', body: JSON.stringify({ platform: 'ios', locale: 'zh-CN', token, generation }),
      })))
      expect(active).toHaveBeenLastCalledWith(true)
    }
    host.takeNotification.mockResolvedValueOnce({ roomId: 'group' })
    host.addListener.mock.calls.at(-1)![1]()
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('group'))
    push.status.mockResolvedValueOnce({ enabled: false })
    changed()
    await vi.waitFor(() => expect(active).toHaveBeenLastCalledWith(false))
    expect(api).toHaveBeenLastCalledWith('/api/mobile/push', expect.objectContaining({ method: 'DELETE' }))
  } finally {
    unsubscribe()
  }
})

test('the calendar bridge preserves the operation ID and expiry and rejects expired approvals', async () => {
  const event = {
    id: 'op', title: '行程', start: '2027-04-01T08:00:00+08:00', end: '2027-04-01T09:00:00+08:00',
    expires: Date.now() + 60000,
  }
  const calendar = native.ValueBrandCalendar
  calendar.writeCalendar.mockResolvedValue({ receipt: 'ref' })
  expect(await writeCalendar(event)).toBe('ref')
  expect(calendar.writeCalendar).toHaveBeenCalledWith({
    ...event, start: Date.parse(event.start), end: Date.parse(event.end),
  })
  await expect(writeCalendar({ ...event, expires: 1 })).rejects.toThrow()
  expect(calendar.writeCalendar).toHaveBeenCalledOnce()
})

test('confirmCscapNative routes to iOS native hardware approval sheet and falls back cleanly without auto-approving', async () => {
  const challenge = {
    instanceId: 'inst_1',
    approvalId: 'apr_100',
    actorId: 'usr_admin',
    commandId: 'member.batch_assign',
    riskTier: 'R2' as const,
    planDigest: 'a'.repeat(64),
    baseStateHash: 'b'.repeat(64),
    serverNonce: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
    spokenSummary: '将 3 位到期会员分配给林婉清',
  }

  // Expired challenge is rejected immediately before touching any native plugin
  await expect(confirmCscapNative({ ...challenge, expiresAt: Date.now() - 10 })).rejects.toThrow()

  // When ValueBrandApproval is unavailable -> clean non-approved fallback result (never auto-approves!)
  native.available.delete('ValueBrandApproval')
  const fallback = await confirmCscapNative(challenge)
  expect(fallback).toEqual({
    approved: false,
    fallbackRequired: true,
    reason: 'native_approval_unavailable',
    transport: 'web-portal-fallback',
  })
  expect(native.ValueBrandApproval.confirmCscap).not.toHaveBeenCalled()

  // When ValueBrandApproval is available -> invokes native Secure Enclave sheet
  native.available.add('ValueBrandApproval')
  native.ValueBrandApproval.confirmCscap.mockResolvedValueOnce({
    approved: true,
    keyId: 'ios_1234567890abcdef',
    signatureBase64: 'MEUCIQ==',
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----\n',
  })
  try {
    const signed = await confirmCscapNative(challenge)
    expect(signed.approved).toBe(true)
    expect(signed.transport).toBe('mobile-native')
    expect(signed.keyId).toBe('ios_1234567890abcdef')
    expect(native.ValueBrandApproval.confirmCscap).toHaveBeenCalledWith(challenge)
  } finally {
    native.available.delete('ValueBrandApproval')
  }
})

test('delegateHeavySqlToDesktop validates read-only SELECT/WITH SQL, clamps rows to <= 200, and supports native & relay dispatch', async () => {
  // Rejects DDL, multi-statement, and protected system tables upfront
  await expect(delegateHeavySqlToDesktop({
    datasetId: 'ds_1',
    sql: 'DROP TABLE business_members',
  })).rejects.toThrow()
  await expect(delegateHeavySqlToDesktop({
    datasetId: 'ds_1',
    sql: 'SELECT * FROM auth_user',
  })).rejects.toThrow()
  await expect(delegateHeavySqlToDesktop({
    datasetId: 'ds_1',
    sql: 'SELECT 1; SELECT 2',
  })).rejects.toThrow()

  // Rejects cleanly when neither native plugin nor relay dispatch is configured
  native.available.delete('ValueBrandBusiness')
  await expect(delegateHeavySqlToDesktop({
    datasetId: 'ds_1',
    sql: 'SELECT tier, COUNT(*) FROM business_members GROUP BY tier',
  })).rejects.toThrow()

  // Relay dispatch path clamps requested maxRows > 200 and slices oversized replies safely
  const dispatch = vi.fn(async payload => ({
    capability: 'analytics.delegate_sql' as const,
    receiptId: 'rcpt_sql_1',
    requestId: payload.requestId,
    datasetId: payload.datasetId,
    status: 'completed' as const,
    sql: payload.sql,
    columns: [{ name: 'tier', type: 'TEXT' }],
    rows: Array.from({ length: 210 }, (_, idx) => ({ tier: `t_${idx}` })),
    rowCount: 210,
    truncated: true,
    elapsedMs: 12,
    resultDigest: 'e'.repeat(64),
    executedAt: Date.now(),
  }))
  const relayReceipt = await delegateHeavySqlToDesktop({
    datasetId: 'ds_vivian',
    targetDeviceId: 'desk_mac',
    sql: 'SELECT tier FROM business_members;',
    maxRows: 500,
    timeoutMs: 90_000,
    dispatch,
  })
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
    capability: 'analytics.delegate_sql',
    datasetId: 'ds_vivian',
    maxRows: 200,
    timeoutMs: 30_000,
  }), expect.any(AbortSignal))
  expect(relayReceipt.rows).toHaveLength(200)
  expect(relayReceipt.rowCount).toBe(200)

  // Native plugin path when ValueBrandBusiness is registered
  native.available.add('ValueBrandBusiness')
  native.ValueBrandBusiness.delegateHeavySql.mockResolvedValueOnce({
    capability: 'analytics.delegate_sql',
    receiptId: 'rcpt_sql_native',
    requestId: 'req_1',
    datasetId: 'ds_vivian',
    status: 'completed',
    sql: 'SELECT 1',
    columns: [{ name: 'one', type: 'INTEGER' }],
    rows: [{ one: 1 }],
    rowCount: 1,
    truncated: false,
    elapsedMs: 4,
    resultDigest: 'f'.repeat(64),
    executedAt: Date.now(),
  })
  try {
    const nativeReceipt = await delegateHeavySqlToDesktop({
      datasetId: 'ds_vivian',
      targetDeviceId: 'desk_mac',
      sql: 'SELECT 1',
      requestId: 'req_1',
    })
    expect(nativeReceipt.receiptId).toBe('rcpt_sql_native')
    expect(native.ValueBrandBusiness.delegateHeavySql).toHaveBeenCalledOnce()
  } finally {
    native.available.delete('ValueBrandBusiness')
  }
})

test('synthesizeOnDevice invokes native iOS NeuTTS plugin when present and degrades cleanly on-device without remote calls', async () => {
  await expect(synthesizeOnDevice({ text: '   ' })).rejects.toThrow()

  // Unavailable native NeuTTS never falls back to browser speechSynthesis or remote cloud TTS
  const osSpeak = vi.fn()
  vi.stubGlobal('speechSynthesis', { speak: osSpeak, cancel: vi.fn(), getVoices: () => [{ localService: true, lang: 'zh-CN' }] })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  native.available.delete('ValueBrandSpeech')
  const unavailable = await synthesizeOnDevice({ text: '欢迎来到 Vivian Club', language: 'zh' })
  expect(unavailable).toMatchObject({
    ok: false,
    engine: 'unavailable',
    reason: 'neutts_unavailable',
    osSpeechFallback: false,
    remoteCallsAllowed: false,
  })
  expect(osSpeak).not.toHaveBeenCalled()
  vi.unstubAllGlobals()

  // Native ValueBrandSpeech available -> routes directly to iOS NeuTtsEngine
  native.available.add('ValueBrandSpeech')
  native.ValueBrandSpeech.synthesizeLocal.mockResolvedValueOnce({
    ok: true,
    engine: 'neutts-local',
    remoteCallsAllowed: false,
    sampleRate: 24000,
    channels: 1,
    format: 'wav',
    mime: 'audio/wav',
    byteLength: 44,
    audioBase64: 'UklGRg==',
  })
  try {
    const res = await synthesizeOnDevice({ text: '今日排课已准备就绪', speaker: 'katy', language: 'zh' })
    expect(res.ok).toBe(true)
    expect(res.engine).toBe('neutts-local')
    expect(res.remoteCallsAllowed).toBe(false)
    expect(native.ValueBrandSpeech.synthesizeLocal).toHaveBeenCalledWith({
      text: '今日排课已准备就绪',
      speaker: 'katy',
      language: 'zh',
      format: 'wav',
    })
  } finally {
    native.available.delete('ValueBrandSpeech')
  }
})
