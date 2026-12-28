// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const device = vi.hoisted(() => ({ platform: 'ios' }))
const native = vi.hoisted(() => ({
  ValueBrand: { readSession: vi.fn() },
  ValueBrandCalendar: { readBusy: vi.fn(), writeCalendar: vi.fn() },
  VivianHealth: { status: vi.fn(), requestAccess: vi.fn(), today: vi.fn() },
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => device.platform, isPluginAvailable: () => true, Plugins: native },
  registerPlugin: (name: keyof typeof native) => native[name],
}))

const calendar = native.ValueBrandCalendar
const health = native.VivianHealth
const session = native.ValueBrand.readSession
const date = '2028-02-29'
const time = (hour: number) => new Date(2028, 1, 29, hour).getTime()

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  device.platform = 'ios'
  session.mockResolvedValue({ value: 'current' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test('defaults to local today and exposes only the union of busy instants, including the midnight boundary', async () => {
  const { readBusy } = await import('../device-tools')
  vi.useFakeTimers().setSystemTime(time(0))
  calendar.readBusy.mockResolvedValue({ busy: [
    { start: time(12), end: time(13), location: 'private' },
    { start: time(18), end: time(24), title: 'private' },
    { start: time(8), end: time(11), attendees: ['private'] },
    { start: time(10), end: time(12) },
  ] })
  expect(await readBusy()).toEqual([
    { start: new Date(time(8)).toISOString(), end: new Date(time(13)).toISOString() },
    { start: new Date(time(18)).toISOString(), end: new Date(time(24)).toISOString() },
  ])
  expect(calendar.readBusy).toHaveBeenCalledWith({ date })
  expect(calendar.writeCalendar).not.toHaveBeenCalled()
})

test('validates local dates before permission and distinguishes a free day from denial or an invalid result', async () => {
  const { readBusy } = await import('../device-tools')
  for (const invalid of ['', '2027-02-29', '2028-2-29', '0000-01-01', date + 'T00:00:00Z']) {
    await expect(readBusy(invalid)).rejects.toMatchObject({ code: 'INVALID_DATE' })
  }
  expect(calendar.readBusy).not.toHaveBeenCalled()
  calendar.readBusy.mockResolvedValueOnce({ busy: [] })
    .mockRejectedValueOnce({ code: 'PERMISSION_DENIED' })
    .mockResolvedValueOnce({ busy: [{ start: time(-1), end: time(9) }] })
  await expect(readBusy(date)).resolves.toEqual([])
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'READ_INTERRUPTED' })
})

test('a missing or switched session blocks calendar previews', async () => {
  const { readBusy } = await import('../device-tools')
  session.mockResolvedValueOnce({})
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'SESSION_CHANGED' })
  expect(calendar.readBusy).not.toHaveBeenCalled()
  calendar.readBusy.mockImplementationOnce(async () => {
    session.mockResolvedValue({ value: 'another' })
    return { busy: [{ start: time(1), end: time(2) }] }
  })
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'SESSION_CHANGED' })
})

test('an intervening background transition invalidates the read even after returning to the foreground', async () => {
  const { readBusy } = await import('../device-tools')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'READ_INTERRUPTED' })
  expect(calendar.readBusy).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  calendar.readBusy.mockImplementationOnce(async () => {
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    hidden.mockReturnValue(false)
    return { busy: [] }
  })
  await expect(readBusy(date)).rejects.toMatchObject({ code: 'READ_INTERRUPTED' })
})

test('HealthKit can hide read denial and partial results retain zero values only for supported metrics', async () => {
  const { readToday } = await import('../device-tools')
  health.status.mockResolvedValue({ available: true, granted: false })
  health.requestAccess.mockResolvedValueOnce({ granted: false }).mockResolvedValueOnce({ granted: true })
  await expect(readToday()).rejects.toMatchObject({ code: 'NO_DATA' })
  expect(health.today).not.toHaveBeenCalled()
  health.today.mockResolvedValue({ steps: 0, sleepMinutes: 45, distanceMeters: NaN, source: 'private' })
  await expect(readToday()).resolves.toEqual({ steps: 0, sleepMinutes: 45 })
})

test('distinguishes unavailable Health Connect, explicit denial and granted access without samples', async () => {
  device.platform = 'android'
  const { readToday } = await import('../device-tools')
  health.status.mockResolvedValueOnce({ available: false, granted: false })
    .mockResolvedValueOnce({ available: true, granted: false })
    .mockResolvedValueOnce({ available: true, granted: true })
  health.requestAccess.mockResolvedValue({ granted: false })
  health.today.mockResolvedValue({})
  await expect(readToday()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  await expect(readToday()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  await expect(readToday()).rejects.toMatchObject({ code: 'NO_DATA' })
  expect(health.requestAccess).toHaveBeenCalledOnce()
  expect(health.today).toHaveBeenCalledOnce()
})

test('switching accounts during permission prevents a subsequent read under the new account', async () => {
  const { readToday } = await import('../device-tools')
  health.status.mockResolvedValue({ available: true, granted: false })
  health.requestAccess.mockImplementation(async () => {
    session.mockResolvedValue({ value: 'another' })
    return { granted: true }
  })
  await expect(readToday()).rejects.toMatchObject({ code: 'SESSION_CHANGED' })
  expect(health.today).not.toHaveBeenCalled()
})

test('a health read that crosses local midnight cannot return yesterday as today', async () => {
  const { readToday } = await import('../device-tools')
  vi.useFakeTimers().setSystemTime(time(24) - 1)
  health.status.mockResolvedValue({ available: true, granted: true })
  health.today.mockImplementation(async () => {
    vi.setSystemTime(time(24))
    return { steps: 42 }
  })
  await expect(readToday()).rejects.toMatchObject({ code: 'READ_INTERRUPTED' })
})
