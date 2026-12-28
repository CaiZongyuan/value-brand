// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import {
  onNotification, platform, readSession, saveAttachment, saveSession, showNotification, updateAppearance, writeCalendar,
} from '../bridge'

const native = vi.hoisted(() => ({
  ValueBrand: {
    readSession: vi.fn(), saveSession: vi.fn(), updateAppearance: vi.fn(async () => {}),
    requestNotifications: vi.fn(), showNotification: vi.fn(), takeNotification: vi.fn(), addListener: vi.fn(),
  },
  ValueBrandDocuments: { saveAttachment: vi.fn() },
  ValueBrandCalendar: { writeCalendar: vi.fn() },
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios' },
  registerPlugin: (name: keyof typeof native) => native[name],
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
