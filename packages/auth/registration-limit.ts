import { isIP } from 'node:net'
import type { HttpBindings } from '@hono/node-server'
import type { Context, MiddlewareHandler } from 'hono'
import type { AppEnv } from '../contracts/server.ts'

function clientAddress(c: Context<AppEnv>) {
  const peer = (c.env as HttpBindings | undefined)?.incoming?.socket.remoteAddress
  // The bundled Caddy configuration proxies to loopback and appends the client address.
  if (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') {
    const forwarded = c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim()
    if (forwarded && isIP(forwarded)) return forwarded
  }
  return peer ?? 'local'
}

export function registrationLimit(): MiddlewareHandler<AppEnv> {
  const attempts = new Map<string, number>()
  let resetAt = 0
  let total = 0
  let active = 0
  return async (c, next) => {
    c.header('Cache-Control', 'no-store')
    // Let Hono buffer the size-limited body before reserving a password hashing slot.
    await c.req.text()
    const now = Date.now()
    if (now >= resetAt) {
      attempts.clear()
      resetAt = now + 60_000
      total = 0
    }
    const address = clientAddress(c)
    const count = attempts.get(address) ?? 0
    const limited = count >= 12 || total >= 120
    if (limited || active >= 4) {
      c.header('Retry-After', limited ? String(Math.ceil((resetAt - now) / 1000)) : '2')
      return c.json({ error: '服务暂时无法完成请求，请稍后重试' }, 429)
    }
    attempts.set(address, count + 1)
    total++
    active++
    try {
      await next()
    } finally {
      active--
    }
  }
}
