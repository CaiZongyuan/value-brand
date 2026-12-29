import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

// Only the server image needs these encodings. Keep desktop and mobile bundles single-copy.
const root = 'apps/web/dist'
for (const path of readdirSync(root, { recursive: true })) {
  if (!/[.](js|css|svg|html|json|wasm)$/.test(path)) continue
  const file = join(root, path)
  const data = readFileSync(file)
  if (data.length < 1024) continue
  const brotli = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
  const gzip = gzipSync(data, { level: 9 })
  if (brotli.length < data.length) writeFileSync(file + '.br', brotli)
  if (gzip.length < data.length) writeFileSync(file + '.gz', gzip)
}
