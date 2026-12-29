import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { bearer } from 'better-auth/plugins/bearer'
import { z } from 'zod'
import type { User } from '../contracts/index.ts'

const bootstrap = z.array(z.object({
  email: z.email().toLowerCase(),
  name: z.string().trim().min(1),
  role: z.enum(['user', 'admin']),
  password: z.string().min(12).max(128),
})).refine(rows => new Set(rows.map(row => row.email)).size === rows.length)

function initialAccounts(development: boolean): z.infer<typeof bootstrap> {
  if (development) {
    return [
      { email: 'user1@example.test', name: '安然', role: 'user', password: '123qwe' },
      { email: 'user2@example.test', name: '小夏', role: 'user', password: '123qwe' },
      { email: 'admin@example.test', name: '林顾问', role: 'admin', password: '123qwe' },
    ]
  }
  const file = process.env.AUTH_BOOTSTRAP_FILE
  if (!file) return []
  const contents = readFileSync(file, 'utf8')
  try {
    return bootstrap.parse(JSON.parse(contents.trim()))
  } catch {
    // Parsing errors may include part of the input, including credentials.
    throw new Error('AUTH_BOOTSTRAP_FILE 需要唯一邮箱、姓名、user 或 admin 角色和 12 至 128 位密码')
  }
}

function authSecret(db: DatabaseSync, development: boolean) {
  const { BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: url, NODE_ENV } = process.env
  db.exec('CREATE TABLE IF NOT EXISTS auth_local (id INTEGER PRIMARY KEY, secret TEXT, demo INTEGER)')
  if (NODE_ENV === 'production') {
    if (!secret || secret.length < 32 || !url) {
      throw new Error('生产环境请设置 BETTER_AUTH_URL 和至少 32 位的独立 BETTER_AUTH_SECRET')
    }
    if (db.prepare('SELECT 1 FROM auth_local WHERE demo = 1').get()) {
      throw new Error('生产环境需要独立数据库，当前数据库已启用开发账号')
    }
    const keys = [secret, process.env.CENTRIFUGO_TOKEN_SECRET, process.env.CENTRIFUGO_API_KEY].filter(Boolean)
    if (new Set(keys).size !== keys.length) throw new Error('生产环境的登录、连接及发布密钥需要分别生成')
    return secret
  }
  // Local instances keep their own cookie signing key through restarts.
  db.prepare('INSERT OR IGNORE INTO auth_local (id, secret, demo) VALUES (1, ?, 0)')
    .run(randomBytes(32).toString('base64url'))
  if (development) db.exec('UPDATE auth_local SET demo = 1 WHERE id = 1')
  return secret || String(db.prepare('SELECT secret FROM auth_local WHERE id = 1').get()!.secret)
}

export async function openAccounts(db: DatabaseSync) {
  const development = process.env.NODE_ENV === 'development'
  const initial = initialAccounts(development)
  const roles = new Map(initial.map(user => [user.email, user.role]))
  const auth = betterAuth({
    database: db,
    baseURL: process.env.BETTER_AUTH_URL || 'http://127.0.0.1:4310',
    secret: authSecret(db, development),
    trustedOrigins: [
      'http://localhost', 'https://localhost', 'app://localhost',
      ...(development ? ['http://127.0.0.1:4310', 'http://localhost:4310', 'http://127.0.0.1:5173', 'http://localhost:5173'] : []),
      ...(process.env.TRUSTED_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    ],
    advanced: { disableOriginCheck: false },
    plugins: [bearer()],
    emailAndPassword: { enabled: true, autoSignIn: false, minPasswordLength: development ? 6 : 12 },
    disabledPaths: ['/sign-up/email'],
    user: {
      modelName: 'auth_user',
      additionalFields: { role: { type: 'string', input: false, defaultValue: 'user' } },
    },
    account: { modelName: 'auth_account' },
    session: { modelName: 'auth_session', cookieCache: { enabled: false } },
    verification: { modelName: 'auth_verification' },
    databaseHooks: {
      user: {
        create: {
          before: async user => ({ data: { ...user, role: roles.get(user.email) ?? 'user' } }),
        },
      },
    },
  })
  const context = await auth.$context
  await context.runMigrations()
  const exists = db.prepare('SELECT 1 FROM auth_user WHERE email = ?')
  const missing = initial.filter(({ email }) => !exists.get(email))
  if (process.env.NODE_ENV === 'production' && !missing.some(account => account.role === 'admin')
    && !db.prepare("SELECT 1 FROM auth_user WHERE role = 'admin'").get()) {
    throw new Error('请使用 AUTH_BOOTSTRAP_FILE 初始化首位管理员')
  }
  for (const { name, email, password } of missing) {
    await auth.api.signUpEmail({ body: { name, email, password } })
  }
  const accounts = db.prepare('SELECT id, name, email, role FROM auth_user ORDER BY rowid')
  return { auth, context, users: () => accounts.all() as User[] }
}
