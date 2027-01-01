import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import subsetFont from 'subset-font'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const siteRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(siteRoot, '..', '..')
const cacheDir = path.join(repoRoot, '.cache', 'fonts')
const masterPath = path.join(cacheDir, 'NotoSerifSC-Regular.otf')
const outDir = path.join(siteRoot, 'src', 'assets', 'fonts')
const outPath = path.join(outDir, 'noto-serif-sc-display-400.woff2')

// Official Google Noto CJK Serif SC Regular (SIL OFL 1.1).
const FONT_URLS = [
  'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Serif/OTF/SimplifiedChinese/NotoSerifCJKsc-Regular.otf',
]

// Collect ONLY Chinese glyphs actually rendered in .editorial-display (<h1> / <h2>) headings
// so the subsetted WOFF2 stays ultra-compact (~70-110 KB instead of 300+ KB).
function collectChineseDisplayChars() {
  const chars = new Set([
    ...'Fioly0123456789·—，。、？！「」：（）+-/%',
    ...'让Agent真正介入你的生意。',
  ])

  const scanDirs = [
    path.join(siteRoot, 'src', 'pages', 'zh-cn'),
    path.join(siteRoot, 'src', 'components', 'editorial'),
  ]

  function extractFromText(str) {
    for (const match of str.matchAll(/[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g)) {
      chars.add(match[0])
    }
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.astro')) {
        const text = fs.readFileSync(full, 'utf8')
        // Capture only <h1> and <h2> elements (the exact elements styled with .editorial-display).
        for (const m of text.matchAll(/<h[12]\b[^>]*>[\s\S]*?<\/h[12]>/gi)) {
          extractFromText(m[0])
        }
      }
    }
  }
  for (const dir of scanDirs) walk(dir)
  return Array.from(chars).sort().join('')
}

async function ensureMasterFont() {
  fs.mkdirSync(cacheDir, { recursive: true })
  if (fs.existsSync(masterPath) && fs.statSync(masterPath).size > 5_000_000) {
    return fs.readFileSync(masterPath)
  }
  console.log('[subset-cjk-font] Downloading NotoSerifCJKsc-Regular.otf into .cache/fonts/ (never committed)...')
  for (const url of FONT_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 5_000_000) throw new Error(`Unexpected font size: ${buf.length}`)
      fs.writeFileSync(masterPath, buf)
      const sha = crypto.createHash('sha256').update(buf).digest('hex')
      console.log(`[subset-cjk-font] Cached master font (${(buf.length / 1048576).toFixed(1)} MiB, sha256=${sha.slice(0, 12)}...)`)
      return buf
    } catch (err) {
      console.warn(`[subset-cjk-font] Mirror failed (${url}): ${err.message}`)
    }
  }
  console.warn('[subset-cjk-font] Falling back cleanly to system Songti SC / Noto Serif CJK SC.')
  return null
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true })
  const text = collectChineseDisplayChars()
  const master = await ensureMasterFont()
  if (!master) {
    // Emit a tiny marker CSS with system serif fallback only if offline without cache.
    fs.writeFileSync(
      path.join(siteRoot, 'src', 'styles', 'cjk-serif.css'),
      '/* Offline build fallback: system Songti SC / STSong / Noto Serif CJK SC */\n',
    )
    return
  }

  const woff2 = await subsetFont(master, text, { targetFormat: 'woff2' })
  fs.writeFileSync(outPath, woff2)
  const kb = (woff2.length / 1024).toFixed(1)
  console.log(`[subset-cjk-font] Built ${path.relative(siteRoot, outPath)} (${text.length} glyphs -> ${kb} KB WOFF2)`)
  if (woff2.length > 120 * 1024) {
    throw new Error(`CJK display serif subset exceeded 120 KB budget: ${kb} KB`)
  }
  const baseCss = `@font-face {
  font-family: 'Noto Serif SC Display';
  src: url('../assets/fonts/noto-serif-sc-display-400.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
`
  fs.writeFileSync(path.join(siteRoot, 'src', 'styles', 'cjk-serif.css'), baseCss)
}

await main()
