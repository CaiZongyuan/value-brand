import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { unavailable } from './client.ts'

type Secrets = { password: string; apiKey?: string }

// Bind credentials to the application account and gateway, even across database restores.
export function vault(keys: Buffer[], origin: string, subject: string, username: string) {
  const context = Buffer.from(JSON.stringify([origin, subject, username]))
  return {
    seal(value: Secrets) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', keys[0], iv)
      cipher.setAAD(context)
      const data = cipher.update(JSON.stringify(value))
      return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()])
    },
    open(blob: Uint8Array): Secrets {
      for (const key of keys) {
        try {
          const cipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
          cipher.setAAD(context)
          cipher.setAuthTag(blob.subarray(-16))
          const data = Buffer.concat([cipher.update(blob.subarray(12, -16)), cipher.final()])
          return JSON.parse(data.toString('utf8'))
        } catch {
          // During rotation, try the previous key. Never return unauthenticated data.
        }
      }
      throw unavailable()
    },
  }
}
