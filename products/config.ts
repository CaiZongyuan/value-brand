import { deepStrictEqual } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import manifest from '../package.json' with { type: 'json' }
import blank from './blank.json' with { type: 'json' }
import vivian from './vivian.json' with { type: 'json' }

const applicationId = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/
const githubRepository = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/

type Product = {
  name: string
  wordmark?: string
  assistantName?: string
  desktopDataName?: string
  desktopId: string
  androidId: string
  assetPrefix: string
  repository: string
  defaultServerUrl: string
  icon: string
  webIcon?: string
  iconSet?: string
  modules: string[]
}

export function validateProduct(config: Product) {
  const { name, assetPrefix, androidId, desktopId, repository, defaultServerUrl, icon } = config
  for (const value of [name, config.desktopDataName ?? name]) {
    if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,47}$/u.test(value) || /[ .]$/.test(value)) {
      throw new Error('Expected a product name suitable for an application filename')
    }
  }
  if (typeof assetPrefix !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,47}$/.test(assetPrefix) || /-test$/i.test(assetPrefix)) {
    throw new Error('Expected an ASCII assetPrefix without the reserved -TEST suffix')
  }
  if (!applicationId.test(androidId) || !applicationId.test(desktopId) || androidId === desktopId) {
    throw new Error('Expected distinct reverse DNS androidId and desktopId')
  }
  if (typeof repository !== 'string' || (repository !== '' && !githubRepository.test(repository))) {
    throw new Error('Expected a GitHub owner/repository')
  }
  if (defaultServerUrl !== '') {
    const url = new URL(defaultServerUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/') {
      throw new Error('Expected an HTTPS origin for defaultServerUrl')
    }
  }
  for (const file of [icon, config.webIcon ?? '']) {
    if (file !== '' && !/^[A-Za-z0-9_-]+\.png$/.test(file)) throw new Error('Expected a PNG filename in products/')
  }
  if (config.iconSet !== undefined && (!icon || !/^[A-Za-z0-9_-]+$/.test(config.iconSet))) {
    throw new Error('Expected a product icon and a directory name in products/')
  }
  return config
}

export function selectProduct(id = 'vivian') {
  if (id === 'vivian') return validateProduct(vivian)
  if (id !== 'blank') throw new Error('VALUE_BRAND_PRODUCT must be vivian or blank')
  const derivative = validateProduct(blank)
  if ((derivative.desktopDataName ?? derivative.name).toLowerCase() === vivian.desktopDataName.toLowerCase()) {
    throw new Error('Blank product shares the Fioly data directory')
  }
  for (const key of ['name', 'assetPrefix', 'androidId', 'desktopId', 'repository'] as const) {
    if (blank[key].toLowerCase() === vivian[key].toLowerCase()) throw new Error('Blank product shares Fioly ' + key)
  }
  return derivative
}

export const product = selectProduct(process.env.VALUE_BRAND_PRODUCT)
export const iconPath = product.icon && join(import.meta.dirname, product.icon)
export const webIconPath = product.webIcon ? join(import.meta.dirname, product.webIcon) : iconPath
export const iconSetPath = product.iconSet ? join(import.meta.dirname, product.iconSet) : ''
export const webIdentity = { ...product, version: manifest.version }

export function verifyWebBuild(web: string) {
  const actual = JSON.parse(readFileSync(join(web, 'product.json'), 'utf8'))
  deepStrictEqual(actual, webIdentity, 'Web product or version mismatch. Run pnpm build with the same VALUE_BRAND_PRODUCT')
}
