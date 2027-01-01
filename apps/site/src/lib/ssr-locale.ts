import { AsyncLocalStorage } from 'node:async_hooks'
import { registerLocaleResolver, type Locale } from '../../../../packages/ui/i18n.ts'

const localeStore = new AsyncLocalStorage<Locale>()
let registered = false

function ensureRegistered() {
  if (registered) return
  registered = true
  registerLocaleResolver(() => localeStore.getStore())
}

// Concurrency-safe server-side locale scoping for Astro static SSG across parallel EN / ZH-CN renders.
export function withSsrLocale<T>(locale: Locale, fn: () => T): T {
  ensureRegistered()
  return localeStore.run(locale, fn)
}
