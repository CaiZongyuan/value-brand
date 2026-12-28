import { useSyncExternalStore } from 'react'

export type Locale = 'zh-CN' | 'en'
const key = 'vb-locale'
let locale: Locale =
  typeof window !== 'undefined' && window.localStorage?.getItem(key) === 'en' ? 'en' : 'zh-CN'
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setLocale(value: Locale) {
  if (value === locale) return
  locale = value
  window.localStorage.setItem(key, value)
  for (const update of listeners) update()
}

export const getLocale = () => locale
export const useLocale = () => useSyncExternalStore(subscribe, getLocale, getLocale)

// Resolve when rendering so changing languages preserves form and conversation state.
export function t(zh: string, en: string) {
  return locale === 'en' ? en : zh
}
