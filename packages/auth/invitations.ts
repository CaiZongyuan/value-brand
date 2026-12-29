import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { UserError, type App, type AppEnv } from '../contracts/server.ts'
import type { openAccounts } from './accounts.ts'

export type MemberInvitation = {
  id: string
  createdAt: number
  expiresAt: number
  status: 'active' | 'claimed' | 'revoked' | 'expired'
}

const lifetime = 24 * 60 * 60 * 1000
const adminPath = '/api/admin/member-invitations'
const creation = z.strictObject({ requestId: z.uuid() })
const invitation = z.strictObject({ instanceId: z.string(), code: z.string().trim().regex(/^[a-zA-Z0-9_-]{22}$/) })
const digest = (code: string) => createHash('sha256').update(code).digest('hex')

export function mountMemberInvitations(
  app: App,
  db: DatabaseSync,
  auth: Awaited<ReturnType<typeof openAccounts>>['context'],
  authenticate: MiddlewareHandler<AppEnv>,
) {
  const instanceId = String(db.prepare('SELECT id FROM instance').get()!.id)
  const { minPasswordLength, maxPasswordLength } = auth.password.config
  const claim = invitation.extend({
    ...creation.shape,
    name: z.string().trim().min(1).max(80),
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    password: z.string().min(minPasswordLength).max(maxPasswordLength),
  })
  db.exec(`CREATE TABLE IF NOT EXISTS auth_member_invites (
    id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, createdBy TEXT NOT NULL, codeHash TEXT NOT NULL UNIQUE,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    revokedAt INTEGER, claimedAt INTEGER, claimedBy TEXT, claimRequestId TEXT
  )`)
  const projection = `SELECT id, createdAt, expiresAt, CASE
    WHEN claimedAt IS NOT NULL THEN 'claimed' WHEN revokedAt IS NOT NULL THEN 'revoked'
    WHEN expiresAt <= ? THEN 'expired' ELSE 'active' END AS status
    FROM auth_member_invites WHERE instanceId = ?`
  const list = db.prepare(projection + ' ORDER BY createdAt DESC, rowid DESC')
  const byCode = db.prepare(projection + ' AND codeHash = ?')
  const byId = db.prepare(projection + ' AND id = ?')
  const authorized = db.prepare(`SELECT 1 FROM auth_session s JOIN auth_user u ON s.userId = u.id
    WHERE s.id = ? AND u.id = ? AND s.expiresAt > ? AND u.role = 'admin'`)
  const issue = db.prepare(`INSERT INTO auth_member_invites
    (id, instanceId, createdBy, codeHash, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(codeHash) DO NOTHING`)
  const revoke = db.prepare(`UPDATE auth_member_invites SET revokedAt = ? WHERE instanceId = ? AND id = ?
    AND revokedAt IS NULL AND claimedAt IS NULL AND expiresAt > ?`)
  const consume = db.prepare(`UPDATE auth_member_invites SET claimedAt = ?, claimedBy = ?, claimRequestId = ?
    WHERE instanceId = ? AND id = ? AND revokedAt IS NULL AND claimedAt IS NULL AND expiresAt > ?`)
  const previous = db.prepare(`SELECT a.password FROM auth_member_invites i
    JOIN auth_user u ON u.id = i.claimedBy JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential'
    WHERE i.id = ? AND i.claimRequestId = ? AND u.name = ? AND u.email = ?`)
  const addUser = db.prepare(`INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role)
    VALUES (?, ?, ?, 0, ?, ?, 'user') ON CONFLICT(email) DO NOTHING`)
  const addAccount = db.prepare(`INSERT INTO auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
    VALUES (?, ?, ?, 'credential', ?, ?, ?)`)

  const admin: MiddlewareHandler<AppEnv> = async (c, next) => {
    const user = c.get('user')
    const expected = c.req.header('X-Expected-User')
    if (expected && expected !== user.id) throw new UserError('当前账号已变更，请重新登录', 401)
    if (user.role !== 'admin') throw new UserError('仅限管理员', 403)
    c.header('Cache-Control', 'no-store')
    await next()
  }
  app.get(adminPath, authenticate, admin, c => c.json(list.all(Date.now(), instanceId)))
  app.post(adminPath, authenticate, admin, async c => {
    const body = creation.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('请求数据格式有误')
    const actor = c.get('user').id
    if (!authorized.get(c.get('authSession').id, actor, new Date().toISOString())) {
      throw new UserError('账号授权已失效', 403)
    }
    // Recreate the same secret only on an authenticated retry. The list and database contain no codes.
    const code = createHmac('sha256', auth.secret)
      .update(JSON.stringify(['member-invitation', instanceId, actor, body.data.requestId]))
      .digest().subarray(0, 16).toString('base64url')
    const hash = digest(code)
    const now = Date.now()
    issue.run(randomUUID(), instanceId, actor, hash, now, now + lifetime)
    const item = byCode.get(now, instanceId, hash) as MemberInvitation
    if (item.status !== 'active') throw new UserError('邀请已失效，请重新创建', 410)
    return c.json({ ...item, code, instanceId })
  })
  app.post(`${adminPath}/:id/revoke`, authenticate, admin, c => {
    const id = c.req.param('id')
    const now = Date.now()
    revoke.run(now, instanceId, id, now)
    const item = byId.get(now, instanceId, id) as MemberInvitation | undefined
    if (!item) throw new UserError('找不到此记录', 404)
    if (item.status !== 'revoked') throw new UserError('内容已更新，请重新查看后再提交。', 409)
    return c.json(item)
  })

  function find(input: z.infer<typeof invitation>) {
    const item = byCode.get(Date.now(), input.instanceId, digest(input.code)) as MemberInvitation | undefined
    if (input.instanceId !== instanceId || !item || item.status === 'expired' || item.status === 'revoked') {
      throw new UserError('邀请无效、已过期或已撤销，请核对实例或向管理员索取新邀请', 410)
    }
    return item
  }

  app.post('/api/member-invitations/verify', async c => {
    const body = invitation.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('请检查邀请码和实例')
    const item = find(body.data)
    if (item.status !== 'active') throw new UserError('邀请已被领取', 409)
    c.header('Cache-Control', 'no-store')
    return c.json({ expiresAt: item.expiresAt, minPasswordLength, maxPasswordLength })
  })

  function register(id: string, input: z.infer<typeof claim>, hash: string) {
    const userId = auth.generateId({ model: 'user' }) || randomUUID()
    const accountId = auth.generateId({ model: 'account' }) || randomUUID()
    // Keep both Better Auth rows and the claim synchronous on the shared SQLite connection.
    db.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now()
      const date = new Date(now).toISOString()
      if (!consume.run(now, userId, input.requestId, instanceId, id, now).changes) {
        db.exec('ROLLBACK')
        return false
      }
      if (!addUser.run(userId, input.name, input.email, date, date).changes) {
        throw new UserError('此邮箱已注册，请登录', 422)
      }
      if (!addAccount.run(accountId, userId, userId, hash, date, date).changes) {
        throw new UserError('服务暂时无法完成请求，请稍后重试', 503)
      }
      db.exec('COMMIT')
      return true
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  app.post('/api/member-invitations/claim', async c => {
    const body = claim.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('请检查邀请码、姓名、邮箱和密码')
    const { name, email, password, requestId } = body.data
    c.header('Cache-Control', 'no-store')
    const item = find(body.data)
    if (item.status === 'active') {
      const hash = await auth.password.hash(password)
      if (register(item.id, body.data, hash)) return c.json({ success: true })
      find(body.data)
    }
    const prior = previous.get(item.id, requestId, name, email)
    if (!prior?.password || !(await auth.password.verify({ password, hash: String(prior.password) }))) {
      throw new UserError('邀请已被领取', 409)
    }
    return c.json({ success: true })
  })
}
