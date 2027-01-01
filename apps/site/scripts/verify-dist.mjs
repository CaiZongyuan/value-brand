import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const siteRoot = path.resolve(__dirname, '..')
const distDir = path.join(siteRoot, 'dist')

const FORBIDDEN_DIST_STRINGS = [
  'nayoukeji',
  'defaultServerUrl',
  'BEGIN PRIVATE KEY',
  'BETTER_AUTH_SECRET',
  'PHK110',
  'D:\\Projects\\',
  'D:\\private\\',
]

const FORBIDDEN_LANDING_RUNTIME_MARKERS = [
  'quickjs-wasi',
  'esbuild-wasm',
  'duckdb-wasm',
  'duckdb-eh.wasm',
  'apache-arrow',
  'bloub-react',
  'wasm-export',
  'centrifuge',
  '@capacitor/core',
  'packages/client-runtime',
]

function walkFiles(dir) {
  const results = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...walkFiles(full))
    else results.push(full)
  }
  return results
}

function gzipSize(buf) {
  return zlib.gzipSync(buf, { level: 9 }).length
}

function fail(message) {
  console.error(`[verify-dist] FAIL: ${message}`)
  process.exitCode = 1
}

function main() {
  if (!fs.existsSync(distDir)) {
    throw new Error(`dist directory not found: ${distDir}`)
  }

  // 1. Verify flat 404.html for GitHub Pages
  const flat404 = path.join(distDir, '404.html')
  if (!fs.existsSync(flat404)) {
    fail('Missing flat dist/404.html required by GitHub Pages.')
  }

  // 2. Verify required EN + ZH-CN routes exist
  const requiredRoutes = [
    'index.html',
    'product/index.html',
    'showcase/index.html',
    'showcase/club/index.html',
    'playground/index.html',
    'download/index.html',
    'changelog/index.html',
    'app/index.html',
    'docs/index.html',
    'zh-cn/index.html',
    'zh-cn/product/index.html',
    'zh-cn/showcase/index.html',
    'zh-cn/showcase/club/index.html',
    'zh-cn/playground/index.html',
    'zh-cn/download/index.html',
    'zh-cn/changelog/index.html',
    'zh-cn/app/index.html',
    'zh-cn/docs/index.html',
    'pagefind/pagefind.js',
  ]
  for (const rel of requiredRoutes) {
    if (!fs.existsSync(path.join(distDir, rel))) {
      fail(`Missing required build output: ${rel}`)
    }
  }

  // 3. Measure Landing first-paint JS (all module scripts referenced by /index.html)
  const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
  const basePrefix = (process.env.SITE_BASE || '/value-brand/').replace(/\/?$/, '/')
  const scriptSrcs = new Set()
  for (const m of indexHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)) {
    scriptSrcs.add(m[1])
  }
  for (const m of indexHtml.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*href="([^"]+)"/gi)) {
    scriptSrcs.add(m[1])
  }

  let landingJsGzip = 0
  const landingFilesChecked = []
  for (const src of scriptSrcs) {
    const rel = src.startsWith(basePrefix) ? src.slice(basePrefix.length) : src.replace(/^\/+/, '')
    const full = path.join(distDir, rel)
    if (!fs.existsSync(full)) {
      fail(`Landing references missing script asset: ${src} (resolved ${rel})`)
      continue
    }
    const content = fs.readFileSync(full)
    landingJsGzip += gzipSize(content)
    landingFilesChecked.push(`${rel} (${(gzipSize(content) / 1024).toFixed(2)} KB gz)`)
    const text = content.toString('utf8')
    for (const marker of FORBIDDEN_LANDING_RUNTIME_MARKERS) {
      if (text.includes(marker)) {
        fail(`Landing script ${rel} contains forbidden runtime marker: ${marker}`)
      }
    }
  }

  // Inline scripts in landing HTML also count toward first-paint JS budget
  for (const m of indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] || ''
    if (/\bsrc\s*=/.test(attrs)) continue
    if (/type\s*=\s*["']application\/(ld\+)?json["']/i.test(attrs)) continue
    landingJsGzip += gzipSize(Buffer.from(m[2] || '', 'utf8'))
  }

  const landingJsKb = landingJsGzip / 1024
  console.log(`[verify-dist] Landing initial JS gzip: ${landingJsKb.toFixed(2)} KB (budget <= 50.00 KB)`)
  if (landingFilesChecked.length > 0) {
    console.log(`[verify-dist] Landing scripts: ${landingFilesChecked.join(', ')}`)
  }
  if (landingJsKb > 50) {
    fail(`Landing initial JS (${landingJsKb.toFixed(2)} KB gzip) exceeds 50 KB budget!`)
  }

  // 4. Verify Hero first-paint visual assets <= 500 KB
  const morningDesk = path.join(distDir, 'media', 'hero', 'morning-desk.avif')
  const morningMob = path.join(distDir, 'media', 'hero', 'morning-mob.avif')
  const fioAvif = path.join(distDir, 'media', 'fio', 'bonbon.avif')
  if (fs.existsSync(morningDesk) && fs.existsSync(fioAvif)) {
    const heroKb = (fs.statSync(morningDesk).size + fs.statSync(fioAvif).size) / 1024
    const mobKb = (fs.statSync(morningMob).size + fs.statSync(fioAvif).size) / 1024
    console.log(`[verify-dist] Hero initial AVIF payload: Desktop ${heroKb.toFixed(1)} KB / Mobile ${mobKb.toFixed(1)} KB (budget <= 500 KB)`)
    if (heroKb > 500) fail(`Hero visual payload ${heroKb.toFixed(1)} KB exceeds 500 KB budget.`)
  }

  // 5. Gate G3: Scan all text artifacts in dist/** for sensitive strings & verify CSP meta exists
  const allFiles = walkFiles(distDir)
  let htmlCount = 0
  for (const file of allFiles) {
    if (!/\.(html|js|mjs|css|json|xml|txt|svg)$/i.test(file)) continue
    const rel = path.relative(distDir, file)
    const text = fs.readFileSync(file, 'utf8')
    for (const forbidden of FORBIDDEN_DIST_STRINGS) {
      if (text.includes(forbidden)) {
        fail(`Forbidden sensitive string "${forbidden}" found in dist/${rel}`)
      }
    }
    if (file.endsWith('.html')) {
      htmlCount++
      if (!/http-equiv="content-security-policy"/i.test(text)) {
        fail(`Missing <meta http-equiv="content-security-policy"> in dist/${rel}`)
      }
      if (/script-src[^;]*'unsafe-inline'/i.test(text)) {
        fail(`Forbidden 'unsafe-inline' in script-src in dist/${rel}`)
      }
    }
  }

  console.log(`[verify-dist] Scanned ${allFiles.length} dist files (${htmlCount} HTML pages).`)
  if (!process.exitCode) {
    console.log('[verify-dist] ALL STATIC GATES PASSED (G2, G3, 404, routes, CSP, budgets).')
  }
}

main()
