import { createHash, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  communityGrant, communityPair, pairedDevice, ticketJob, ticketReceipt, ticketResult,
  type TicketJob, type TicketReceipt,
} from '../contracts/community-device.ts'

export type CommunityClientConfig = {
  server: string; account: string; ticketsUrl: string; ticketsToken: string; stateFile: string
}

export class CommunityConfigurationError extends Error {}

function address(value: string) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new CommunityConfigurationError('请使用 HTTPS 地址，凭据单独配置。')
  }
  return url
}

export class CommunityRequestError extends Error {
  constructor(readonly status: number) {
    super('社群设备请求失败 HTTP ' + status)
  }
}

async function checkTickets(endpoint: URL, token: string, job: TicketJob): Promise<TicketReceipt['result']> {
  const url = new URL(endpoint)
  url.searchParams.set('eventId', job.eventId)
  const response = await fetch(url, {
    method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(12_000),
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, 'Idempotency-Key': job.runId },
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return { error: response.status >= 500 || response.status === 429 ? 'unavailable' : 'invalid' }
  }
  const bytes: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 16_384) return { error: 'invalid' }
    bytes.push(chunk)
  }
  try {
    const result = ticketResult.strip().safeParse(JSON.parse(Buffer.concat(bytes).toString()))
    return result.success ? result.data : { error: 'invalid' }
  } catch {
    return { error: 'invalid' }
  }
}

export function openCommunityDevice(config: CommunityClientConfig, sendToInstance = fetch) {
  const server = address(config.server)
  const endpoint = address(config.ticketsUrl)
  const account = communityGrant.shape.account.parse(config.account)
  if (server.pathname !== '/' || !config.ticketsToken || server.origin === endpoint.origin) {
    throw new CommunityConfigurationError('请核对实例根地址和独立票务账号。')
  }
  mkdirSync(dirname(config.stateFile), { recursive: true, mode: 0o700 })
  closeSync(openSync(config.stateFile, 'a', 0o600))
  const db = new DatabaseSync(config.stateFile)
  db.exec(`CREATE TABLE IF NOT EXISTS community_client (
    binding TEXT PRIMARY KEY, pairHash TEXT NOT NULL, token TEXT NOT NULL, grantInfo TEXT, pending TEXT
  )`)
  const binding = JSON.stringify([server.origin, endpoint.href, account])

  async function rpc(path: string, body: unknown, token?: string) {
    const response = await sendToInstance(new URL('/api/community-device/' + path, server), {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new CommunityRequestError(response.status)
    return response.json()
  }

  async function pair(code: string) {
    const pairHash = createHash('sha256').update(code).digest('hex')
    const input = communityPair.parse({ code, account, token: 'cd_' + randomBytes(32).toString('base64url') })
    const saved = db.prepare(`INSERT INTO community_client(binding,pairHash,token) VALUES (?,?,?)
      ON CONFLICT(binding) DO UPDATE SET pairHash=excluded.pairHash,
        token=CASE WHEN pairHash=excluded.pairHash THEN token ELSE excluded.token END
      WHERE pending IS NULL AND (grantInfo IS NULL OR pairHash=excluded.pairHash) RETURNING token`)
      .get(binding, pairHash, input.token)
    if (!saved) throw new CommunityConfigurationError('已登记其他设备，请用 FIOLY_COMMUNITY_STATE 指定独立状态文件。')
    const grant = pairedDevice.parse(await rpc('pair', { ...input, token: saved.token }))
    if (grant.account !== account) throw new CommunityConfigurationError('票务账号不符。')
    const update = db.prepare('UPDATE community_client SET grantInfo=? WHERE binding=? AND token=?')
      .run(JSON.stringify(grant), binding, saved.token)
    if (!update.changes) throw new CommunityConfigurationError('配对已变化，请重新核对。')
    return grant
  }

  async function poll() {
    // Serialize local readers across processes and commit the outbox before attempting delivery.
    db.exec('BEGIN IMMEDIATE')
    let receipt: TicketReceipt
    let token: string
    try {
      const state = db.prepare('SELECT * FROM community_client WHERE binding=?').get(binding)
      if (!state?.grantInfo) throw new CommunityConfigurationError('请先配对社群设备。')
      token = String(state.token)
      const grant = pairedDevice.parse(JSON.parse(String(state.grantInfo)))
      if (state.pending) {
        receipt = ticketReceipt.parse(JSON.parse(String(state.pending)))
      } else {
        const { job } = z.strictObject({ job: ticketJob.nullable() }).parse(await rpc('claim', {}, token))
        if (!job) {
          db.exec('COMMIT')
          return null
        }
        if (job.communityId !== grant.communityId || job.deviceId !== grant.deviceId || job.eventId !== grant.eventId ||
            job.account !== account || grant.account !== account || job.deadline <= Date.now() || grant.expiresAt <= Date.now()) {
          throw new CommunityConfigurationError('设备任务不在授权范围内。')
        }
        const lease = { runId: job.runId, lease: job.lease }
        const { leaseUntil } = z.strictObject({ leaseUntil: z.int() }).parse(await rpc('ping', lease, token))
        if (Math.min(leaseUntil, job.deadline, grant.expiresAt) <= Date.now()) throw new CommunityRequestError(409)
        const result = await checkTickets(endpoint, config.ticketsToken, job).catch(() => ({ error: 'unavailable' as const }))
        receipt = { ...lease, result }
        db.prepare('UPDATE community_client SET pending=? WHERE binding=?').run(JSON.stringify(receipt), binding)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    const result = z.strictObject({ late: z.boolean() }).parse(await rpc('receipt', receipt, token))
    db.prepare('UPDATE community_client SET pending=NULL WHERE binding=? AND pending=?').run(binding, JSON.stringify(receipt))
    return result
  }

  return { pair, poll, close: () => db.close() }
}
