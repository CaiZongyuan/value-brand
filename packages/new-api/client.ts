import { z } from 'zod'
import { UserError } from '../contracts/server.ts'

export function unavailable() {
  return new UserError('模型网关暂不可用，请联系管理员。', 503)
}

// Losing the response to a write is different from a definite rejection.
export class Rejected extends UserError {
  constructor(status: number) {
    super(status === 429 ? '模型网关繁忙，请稍后重试。' : '模型网关拒绝了操作，请联系管理员。', status === 429 ? 429 : 503)
  }
}

const user = z.object({ id: z.int().positive(), username: z.string(), role: z.literal(1), status: z.literal(1), quota: z.int() })
const session = z.object({ access_token: z.string().min(1), user })
const token = z.object({
  id: z.int().positive(), user_id: z.int().positive(), name: z.literal('value-brand'), status: z.int(),
  model_limits: z.string(), model_limits_enabled: z.boolean(), unlimited_quota: z.boolean(), expired_time: z.int(),
})
const tokens = z.object({ total: z.int().min(0).max(1), items: z.array(token) })
const envelope = z.object({ success: z.boolean(), data: z.unknown().optional() })

export function newApiClient(origin: string, admin: string) {
  async function request(path: string, auth: string, method = 'GET', body?: object, onReceipt?: (id: string) => void) {
    const response = await fetch(origin + '/api' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + auth }) },
      body: JSON.stringify(body),
    })
    const id = response.headers.get('X-Oneapi-Request-Id')
    if (id && /^\d{23}[A-Za-z0-9]{16}$/.test(id)) onReceipt?.(id)
    if ([400, 401, 403, 429].includes(response.status)) throw new Rejected(response.status)
    if (!response.ok) throw unavailable()
    const result = envelope.parse(await response.json())
    if (!result.success) throw new Rejected(response.status)
    return result.data
  }

  return {
    async quotaPerUnit() {
      const { quota_per_unit } = z.object({ quota_per_unit: z.int().positive() }).parse(await request('/status', ''))
      return quota_per_unit
    },

    async account(id: number, username: string) {
      const result = user.parse(await request('/user/' + id, admin))
      if (result.id !== id || result.username !== username) throw unavailable()
      return result
    },

    async login(username: string, password: string, userId: number | null) {
      // The persisted password proves ownership even after a lost create response.
      if (!userId) {
        const result = await request('/user/search?keyword=' + encodeURIComponent(username), admin)
        const page = z.object({ total: z.int().nonnegative() }).parse(result)
        if (!page.total) await request('/user/', admin, 'POST', { username, password, role: 1 })
      }
      const login = await request('/user/login', '', 'POST', { username, password })
      const auth = session.parse(login)
      if (auth.user.username !== username || (userId && auth.user.id !== userId)) throw unavailable()
      return auth
    },

    async token(auth: string, userId: number) {
      const page = tokens.parse(await request('/token/', auth))
      if (page.total !== page.items.length || (page.total && page.items[0].user_id !== userId)) throw unavailable()
      return page.items[0] ?? null
    },

    async saveToken(auth: string, models: string, id?: number) {
      await request('/token/', auth, id ? 'PUT' : 'POST', {
        id, name: 'value-brand', expired_time: -1, unlimited_quota: true, allow_user_quota_query: false,
        model_limits_enabled: true, model_limits: models,
      })
    },

    async revoke(auth: string, id: number) {
      await request('/token/' + id, auth, 'DELETE')
    },

    async apiKey(auth: string, id: number) {
      const result = await request('/token/' + id + '/key', auth, 'POST')
      return 'sk-' + z.object({ key: z.string().regex(/^[A-Za-z0-9]{48}$/) }).parse(result).key
    },

    async adjust(id: number, delta: number, onReceipt: (id: string) => void) {
      await request('/user/manage', admin, 'POST', {
        id, action: 'add_quota', mode: delta > 0 ? 'add' : 'subtract', value: Math.abs(delta),
      }, onReceipt)
    },

    async confirmAdjustment(auth: string, userId: number, requestId: string, delta: number) {
      const result = await request('/log/self?type=1&request_id=' + encodeURIComponent(requestId), auth)
      const entry = z.object({
        request_id: z.literal(requestId), type: z.literal(1), user_id: z.literal(userId), other: z.string(),
      })
      const page = z.object({ total: z.literal(1), items: z.tuple([entry]) }).parse(result)
      const op = z.object({
        action: z.literal(delta > 0 ? 'user.quota_add' : 'user.quota_subtract'),
        params: z.object({ target_user_id: z.literal(userId), quota: z.literal(Math.abs(delta)) }),
      })
      z.object({ op }).parse(JSON.parse(page.items[0].other))
    },
  }
}
