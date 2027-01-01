import { useSyncExternalStore } from 'react'

export type Locale = 'zh-CN' | 'en'
const key = 'vb-locale'

function readStoredLocale(): Locale {
  if (typeof window === 'undefined') return 'zh-CN'
  try {
    return window.localStorage?.getItem(key) === 'en' ? 'en' : 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

let locale: Locale = readStoredLocale()
let resolver: (() => Locale | undefined) | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Allows server-side concurrent SSG runtimes (e.g. AsyncLocalStorage) to scope locale without browser globals.
export function registerLocaleResolver(next: (() => Locale | undefined) | null) {
  resolver = next
}

export function setLocale(value: Locale, options?: { persist?: boolean }) {
  const persist = options?.persist !== false
  if (value === locale) return
  locale = value
  if (persist && typeof window !== 'undefined') {
    try {
      window.localStorage?.setItem(key, value)
    } catch {
      // Storage may be unavailable in restricted contexts; in-memory locale still updates.
    }
  }
  for (const update of listeners) update()
}

export const getLocale = (): Locale => resolver?.() ?? locale
export const useLocale = () => useSyncExternalStore(subscribe, getLocale, getLocale)

// Resolve when rendering so changing languages preserves form and conversation state.
export function t(zh: string, en: string) {
  return getLocale() === 'en' ? en : zh
}
