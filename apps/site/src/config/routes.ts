export type SiteLocale = 'en' | 'zh-CN'

const RAW_BASE = import.meta.env.BASE_URL || '/'

export function normalizedBase(): string {
  return RAW_BASE.endsWith('/') ? RAW_BASE : `${RAW_BASE}/`
}

// Always prefix internal routes & public/ assets with the active Astro base (/value-brand/ or /).
export function withBase(path: string): string {
  if (!path) return normalizedBase()
  if (/^(https?:|mailto:|tel:|#)/i.test(path)) return path
  const clean = path.replace(/^\/+/, '')
  return `${normalizedBase()}${clean}`
}

export function stripBase(pathname: string): string {
  const base = normalizedBase()
  const stripped = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\/+/, '')
  return `/${stripped.replace(/^\/+/, '')}`
}

export function localePath(locale: SiteLocale, logicalPath: string): string {
  const clean = logicalPath.replace(/^\/+/, '').replace(/\/+$/, '')
  const prefix = locale === 'zh-CN' ? 'zh-cn/' : ''
  if (!clean) return withBase(prefix)
  return withBase(`${prefix}${clean}/`)
}

export function switchLocalePath(currentPathname: string, targetLocale: SiteLocale): string {
  const rel = stripBase(currentPathname)
  const withoutLocale = rel.startsWith('/zh-cn/')
    ? rel.slice('/zh-cn'.length)
    : rel === '/zh-cn'
      ? '/'
      : rel
  return localePath(targetLocale, withoutLocale)
}

export function absoluteUrl(site: URL | undefined, pathWithOrWithoutBase: string): string {
  const baseOrigin = site ?? new URL('https://caizongyuan.github.io')
  const prefixed = pathWithOrWithoutBase.startsWith(normalizedBase())
    ? pathWithOrWithoutBase
    : withBase(pathWithOrWithoutBase)
  return new URL(prefixed, baseOrigin).toString()
}

export const PRIMARY_NAV = [
  { key: 'product', en: 'Product', zh: '产品', path: 'product' },
  { key: 'showcase', en: 'Use cases', zh: '行业案例', path: 'showcase' },
  { key: 'playground', en: 'Playground', zh: '交互演示', path: 'playground' },
  { key: 'docs', en: 'Docs', zh: '文档', path: 'docs' },
  { key: 'download', en: 'Download', zh: '下载', path: 'download' },
] as const
