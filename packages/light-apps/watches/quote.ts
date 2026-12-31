import { amount, source, type Result, type Source } from './contract.ts'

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

function extractPrice(value: unknown, { field, currency }: Source) {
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

// JSON.parse resolves duplicate keys to the last value. Check each object, including escaped keys.
function duplicates(text: string) {
  const scopes: Set<string>[] = []
  for (const [token] of text.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/g)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '}') scopes.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const keys = scopes.at(-1)!
      if (keys.has(key)) return true
      keys.add(key)
    }
  }
  return false
}

const maxSize = 64 * 1024

async function readQuote(response: Response, input: Source): Promise<Result> {
  const reader = response.body?.getReader()
  try {
    if (response.redirected || response.type === 'opaqueredirect') return { error: 'blocked' }
    if (response.status !== 200) return { error: 'http', status: response.status }
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (!reader || (mime !== 'application/json' && mime !== 'application/ld+json')) return { error: 'quote' }
    if (Number(response.headers.get('content-length')) > maxSize) return { error: 'size' }
    const bytes = new Uint8Array(maxSize)
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.length > maxSize) return { error: 'size' }
      bytes.set(value, length)
      length += value.length
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))
      const price = extractPrice(JSON.parse(text), input)
      return price && !duplicates(text) ? { price } : { error: 'quote' }
    } catch {
      return { error: 'quote' }
    }
  } finally {
    void reader?.cancel().catch(() => {})
  }
}

export type ReadSource = (url: string, signal: AbortSignal) => Promise<Response>

export const readPublic: ReadSource = (url, signal) => fetch(url, {
  method: 'GET', signal, redirect: 'error', credentials: 'omit', mode: 'cors', cache: 'no-store', referrerPolicy: 'no-referrer',
})

export async function checkQuote(input: Source, signal: AbortSignal, read: ReadSource = readPublic): Promise<Result> {
  if (!source.safeParse(input).success) return { error: 'blocked' }
  try {
    signal.throwIfAborted()
    const response = await read(input.url, signal)
    const result = await readQuote(response, input)
    signal.throwIfAborted()
    return result
  } catch {
    return { error: signal.aborted ? 'timeout' : 'network' }
  }
}
