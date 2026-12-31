import { readFileSync } from 'node:fs'
import { connect } from 'node:http2'
import { importPKCS8, SignJWT } from 'jose'
import { z } from 'zod'
import type { PushChannels, PushDelivery, Wakeup } from '../../packages/auth/mobile-push.ts'

const google = z.object({ project_id: z.string().regex(/^[a-z0-9-]+$/), client_email: z.email(), private_key: z.string() })
const apple = z.object({
  teamId: z.string().regex(/^[A-Z0-9]+$/), keyId: z.string().regex(/^[A-Z0-9]+$/),
  topic: z.string().regex(/^[a-zA-Z0-9.-]+$/), privateKey: z.string(), sandbox: z.boolean(),
})

function cachedToken(issue: (signal: AbortSignal) => Promise<string>) {
  let current: Promise<string> | undefined
  let expires = 0
  return {
    get(signal: AbortSignal) {
      if (!current || expires <= Date.now()) {
        expires = Date.now() + 45 * 60_000
        current = issue(signal).catch(error => {
          current = undefined
          throw error
        })
      }
      return current
    },
    invalidate() { current = undefined },
  }
}

export function wakeupData({ generation, roomId, seq }: Wakeup) {
  return { generation, roomId, seq: String(seq) }
}

async function firebase(config: z.infer<typeof google>): Promise<PushDelivery> {
  const key = await importPKCS8(config.private_key, 'RS256')
  const endpoint = 'https://oauth2.googleapis.com/token'
  const credentials = cachedToken(async signal => {
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer(config.client_email).setAudience(endpoint)
      .setIssuedAt().setExpirationTime('1h').sign(key)
    const response = await fetch(endpoint, {
      method: 'POST', signal, redirect: 'error',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    })
    if (!response.ok) throw new Error('FCM 授权失败')
    return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token
  })
  const url = 'https://fcm.googleapis.com/v1/projects/' + config.project_id + '/messages:send'
  return async (item, signal) => {
    const token = await credentials.get(signal)
    const response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: {
        token: item.token, data: wakeupData(item), android: { priority: 'HIGH', ttl: '600s' },
      } }),
    })
    if (response.ok) return 'sent'
    if (response.status === 401) credentials.invalidate()
    const body = await response.json().catch(() => null)
    return body?.error?.details?.some((detail: { errorCode?: string }) => detail.errorCode === 'UNREGISTERED')
      ? 'expired' : 'retry'
  }
}

async function apns(config: z.infer<typeof apple>): Promise<PushDelivery> {
  const key = await importPKCS8(config.privateKey, 'ES256')
  const credentials = cachedToken(() => new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: config.keyId })
    .setIssuer(config.teamId).setIssuedAt().sign(key))
  const host = config.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'
  return async (item, signal) => {
    const token = await credentials.get(signal)
    signal.throwIfAborted()
    const status = await new Promise<number>((resolve, reject) => {
      const connection = connect(host)
      const close = () => connection.destroy()
      connection.on('error', reject)
      connection.once('close', () => {
        signal.removeEventListener('abort', close)
        reject(new Error('APNs 连接已关闭'))
      })
      signal.addEventListener('abort', close, { once: true })
      const request = connection.request({
        ':method': 'POST', ':path': '/3/device/' + item.token,
        authorization: 'bearer ' + token, 'apns-topic': config.topic, 'apns-push-type': 'alert',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 600), 'apns-collapse-id': item.roomId,
      })
      request.on('error', error => { close(); reject(error) })
      request.once('response', headers => {
        resolve(Number(headers[':status']))
        connection.close()
      })
      request.resume()
      request.end(JSON.stringify({
        aps: { alert: item.locale === 'en' ? 'You have a new message.' : '你有新的消息，点击查看', sound: 'default' },
        ...wakeupData(item),
      }))
    })
    if (status === 403) credentials.invalidate()
    if (status === 410) return 'expired'
    return status === 200 ? 'sent' : 'retry'
  }
}

export async function mobilePushChannels(): Promise<PushChannels> {
  const channels: PushChannels = {}
  const { FIOLY_FCM_CREDENTIALS: fcm, FIOLY_APNS_CREDENTIALS: ios } = process.env
  if (fcm) channels.android = await firebase(google.parse(JSON.parse(readFileSync(fcm, 'utf8'))))
  if (ios) channels.ios = await apns(apple.parse(JSON.parse(readFileSync(ios, 'utf8'))))
  return channels
}
