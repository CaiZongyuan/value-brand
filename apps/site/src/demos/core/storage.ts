import type { z } from 'zod'

export const DEMO_STORAGE_PREFIX = 'fioly_demo_v1:'
const MAX_PAYLOAD_BYTES = 32 * 1024

const memoryFallback = new Map<string, string>()

function fullKey(key: string): string {
  return `${DEMO_STORAGE_PREFIX}${key}`
}

export function readDemoStorage<T>(key: string, schema: z.ZodType<T>): T | null {
  const namespaced = fullKey(key)
  let raw: string | null = null
  if (typeof window !== 'undefined') {
    try {
      raw = window.localStorage?.getItem(namespaced) ?? null
    } catch {
      raw = memoryFallback.get(namespaced) ?? null
    }
  } else {
    raw = memoryFallback.get(namespaced) ?? null
  }
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const checked = schema.safeParse(parsed)
    if (checked.success) return checked.data
    removeDemoStorage(key)
    return null
  } catch {
    removeDemoStorage(key)
    return null
  }
}

export function writeDemoStorage<T>(key: string, value: T): boolean {
  const namespaced = fullKey(key)
  const serialized = JSON.stringify(value)
  if (serialized.length > MAX_PAYLOAD_BYTES) return false
  memoryFallback.set(namespaced, serialized)
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.setItem(namespaced, serialized)
      return true
    } catch {
      return false
    }
  }
  return true
}

export function removeDemoStorage(key: string): void {
  const namespaced = fullKey(key)
  memoryFallback.delete(namespaced)
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem(namespaced)
    } catch {
      // Ignore restricted storage environments.
    }
  }
}

export function clearAllDemoStorage(): number {
  let removed = 0
  for (const key of [...memoryFallback.keys()]) {
    if (key.startsWith(DEMO_STORAGE_PREFIX)) {
      memoryFallback.delete(key)
      removed++
    }
  }
  if (typeof window !== 'undefined') {
    try {
      const storage = window.localStorage
      if (storage) {
        const toDelete: string[] = []
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i)
          if (k && k.startsWith(DEMO_STORAGE_PREFIX)) toDelete.push(k)
        }
        for (const k of toDelete) {
          storage.removeItem(k)
          removed++
        }
      }
    } catch {
      // Ignore restricted storage environments.
    }
  }
  return removed
}
