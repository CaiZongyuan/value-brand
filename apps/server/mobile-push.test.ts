import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { afterEach, expect, test, vi } from 'vitest'
import type { Wakeup } from '../../packages/auth/mobile-push.ts'
import { mobilePushChannels, wakeupData } from './mobile-push.ts'

const http2 = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('node:http2', () => http2)

const item: Wakeup = {
  token: 'abcd'.repeat(16), generation: '706d29d0-ac90-45d6-8d55-f600aa4b1aff', roomId: 'room',
  seq: 2, locale: 'zh-CN', platform: 'android',
}
const paths: string[] = []
async function credentials(platform: 'APNS' | 'FCM') {
  const dir = mkdtempSync(join(tmpdir(), 'fioly-notification-test-'))
  paths.push(dir)
  const file = join(dir, 'credentials.json')
  const { privateKey } = await generateKeyPair(platform === 'APNS' ? 'ES256' : 'RS256', { extractable: true })
  const key = await exportPKCS8(privateKey)
  const data = platform === 'APNS'
    ? { teamId: 'TESTTEAM', keyId: 'TESTKEY', topic: 'org.example.app', privateKey: key, sandbox: true }
    : { project_id: 'fioly-test', client_email: 'test@example.org', private_key: key }
  writeFileSync(file, JSON.stringify(data))
  vi.stubEnv('FIOLY_FCM_CREDENTIALS', '')
  vi.stubEnv('FIOLY_APNS_CREDENTIALS', '')
  vi.stubEnv('FIOLY_' + platform + '_CREDENTIALS', file)
  return mobilePushChannels()
}
afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

test('FCM uses a short-lived provider token and removes only an unregistered target', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'temporary' }))
    .mockResolvedValueOnce(Response.json({ name: 'sent' }))
    .mockResolvedValueOnce(Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 }))
  vi.stubGlobal('fetch', request)
  const channels = await credentials('FCM')
  const signal = new AbortController().signal
  expect(await channels.android!(item, signal)).toBe('sent')
  expect(await channels.android!(item, signal)).toBe('expired')
  expect(request).toHaveBeenCalledTimes(3)
  const [url, options] = request.mock.calls[1]
  expect(url).toBe('https://fcm.googleapis.com/v1/projects/fioly-test/messages:send')
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer temporary')
  const payload = JSON.parse(String(options?.body))
  expect(payload.message.data).toEqual(wakeupData(item))
  expect(payload.message.notification).toBeUndefined()
})

test('APNs uses the sandbox only when selected, sends generic text and retires stale destinations', async () => {
  const request = Object.assign(new EventEmitter(), {
    resume: vi.fn(),
    end: vi.fn(() => queueMicrotask(() => request.emit('response', { ':status': 410 }))),
  })
  const connection = Object.assign(new EventEmitter(), {
    request: vi.fn(() => request),
    close: vi.fn(() => connection.emit('close')),
    destroy: vi.fn(),
  })
  http2.connect.mockReturnValue(connection)
  const channels = await credentials('APNS')
  expect(await channels.ios!({ ...item, platform: 'ios' }, new AbortController().signal)).toBe('expired')
  expect(http2.connect).toHaveBeenCalledWith('https://api.sandbox.push.apple.com')
  expect(connection.request).toHaveBeenCalledWith(expect.objectContaining({
    'apns-topic': 'org.example.app', 'apns-collapse-id': 'room', ':path': '/3/device/' + item.token,
  }))
  expect(request.end).toHaveBeenCalledWith(JSON.stringify({
    aps: { alert: '你有新的消息，点击查看', sound: 'default' }, ...wakeupData(item),
  }))
})
