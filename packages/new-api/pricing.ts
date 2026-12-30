import { z } from 'zod'
import type { PriceChange } from '../contracts/new-api.ts'
import { UserError } from '../contracts/server.ts'
import { unavailable } from './client.ts'

const rates = z.record(z.string(), z.number().nonnegative())
const options = z.array(z.object({ key: z.string(), value: z.unknown() }))
const response = z.object({ success: z.literal(true), data: z.unknown().optional() })
export const priceChange = z.strictObject({
  model: z.string().min(1).max(256), previous: z.number().nonnegative().nullable(),
  priceUsd: z.number().positive().max(1000000).nullable(),
})

export function newApiPrices(origin: string, token: string) {
  async function request(value?: Record<string, number>) {
    try {
      const result = await fetch(origin + '/api/option/', {
        method: value ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: value && JSON.stringify({ key: 'ModelPrice', value: JSON.stringify(value) }),
      })
      if (!result.ok) throw unavailable()
      return response.parse(await result.json()).data
    } catch {
      throw unavailable()
    }
  }

  async function read() {
    try {
      const option = options.parse(await request()).find(row => row.key === 'ModelPrice')
      if (typeof option?.value !== 'string') throw unavailable()
      return rates.parse(JSON.parse(option.value))
    } catch {
      throw unavailable()
    }
  }

  return {
    async current(model: string) {
      const values = await read()
      return Object.hasOwn(values, model) ? values[model] : null
    },
    async save({ model, previous, priceUsd }: PriceChange, authorize: () => void) {
      // rc.53 replaces the entire option. Only merge one model into a freshly read map.
      const values = await read()
      const current = Object.hasOwn(values, model) ? values[model] : null
      if (current === priceUsd) return
      if (current !== previous) throw new UserError('模型定价已变更，请刷新后重试。', 409)
      if (priceUsd === null) delete values[model]
      else values[model] = priceUsd
      authorize()
      await request(values)
    },
  }
}
