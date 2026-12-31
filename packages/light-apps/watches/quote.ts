import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../../contracts/server.ts'
import { publicUrl, requestPublic, type Access } from '../../files/network.ts'
import { amount, type Configuration, type Result } from './contract.ts'

function validObject(value: unknown, currency: string): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.error || record.success === false || record.available === false || record.inStock === false) return false
  if ('availability' in record && record.availability !== 'InStock' && record.availability !== 'https://schema.org/InStock') return false
  if ('priceValidUntil' in record && (typeof record.priceValidUntil !== 'string'
    || !(Date.parse(record.priceValidUntil) > Date.now()))) return false
  return ['priceCurrency', 'price_currency', 'currency', 'currencyCode', 'currency_code']
    .every(key => !(key in record) || record[key] === currency)
}

function extractPrice(value: unknown, { field, currency }: Configuration) {
  if (!validObject(value, currency)) return
  if (field) {
    for (const key of field.split('.')) {
      if (!validObject(value, currency) || !Object.hasOwn(value, key)) return
      value = value[key]
    }
    return amount(value)
  }
  const offer = value['@type'] === 'Product' ? value.offers : value
  if (!validObject(offer, currency) || offer['@type'] !== 'Offer' || offer.priceCurrency !== currency) return
  return amount(offer.price)
}

export async function checkQuote(db: DatabaseSync, source: Configuration, access: Access): Promise<Result> {
  try {
    const url = publicUrl(source.url)
    if (url.protocol !== 'https:') return { error: 'blocked' }
    const response = await requestPublic(url, access)
    if (response.status !== 200) return { error: 'http', status: response.status }
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (mime !== 'application/json' && mime !== 'application/ld+json') return { error: 'quote' }
    const bytes = await response.arrayBuffer()
    access.check()
    if (bytes.byteLength > 64 * 1024) return { error: 'size' }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const price = extractPrice(JSON.parse(text), source)
      if (!price) return { error: 'quote' }
      // JSON.parse keeps the last value when an object repeats a price or currency key.
      const duplicate = db.prepare("SELECT 1 FROM json_tree(?) WHERE typeof(key)='text' GROUP BY parent,key HAVING count(*)>1 LIMIT 1")
      return duplicate.get(text) ? { error: 'quote' } : { price }
    } catch {
      return { error: 'quote' }
    }
  } catch (error) {
    if (access.signal.aborted) return { error: 'timeout' }
    if (error instanceof UserError) return { error: error.status === 413 ? 'size' : 'blocked' }
    return { error: 'network' }
  }
}
