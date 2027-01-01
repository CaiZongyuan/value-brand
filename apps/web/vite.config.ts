import { defineConfig, type Plugin } from 'vite'
import tailwind from '@tailwindcss/vite'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconSetPath, product, webIconPath, webIdentity } from '../../products/config.ts'
import { projectAssets } from './project-assets.ts'
import { speechAssets } from './speechAssets.ts'
import { nativeGardenAssets } from '../mobile/garden-assets.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../..')

function resolveCommonRepoRoot(): string | null {
  const dotGit = join(repoRoot, '.git')
  try {
    if (statSync(dotGit).isFile()) {
      const text = readFileSync(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/m.exec(text)
      if (match) {
        const gitDir = resolve(repoRoot, match[1].trim())
        const worktreesIdx = gitDir.replace(/\\/g, '/').lastIndexOf('/.git/worktrees/')
        if (worktreesIdx > 0) return gitDir.slice(0, worktreesIdx)
      }
    }
  } catch {
    return null
  }
  return null
}

function duckdbAssets(): Plugin {
  const distDir = join(repoRoot, 'node_modules/@duckdb/duckdb-wasm/dist')
  const files = new Map<string, string>()

  for (const name of ['duckdb-eh.wasm', 'duckdb-browser-eh.worker.js']) {
    const abs = join(distDir, name)
    if (existsSync(abs)) files.set('assets/duckdb/' + name, abs)
  }

  const extRel = 'assets/duckdb/extensions/v1.5.4/wasm_eh/json.duckdb_extension.wasm'
  const publicExt = join(__dirname, 'public', extRel)
  if (!existsSync(publicExt)) {
    const commonRoot = resolveCommonRepoRoot()
    const candidates = [
      join(repoRoot, '.cache/duckdb/extensions/v1.5.4/wasm_eh/json.duckdb_extension.wasm'),
      join(repoRoot, '.cache/duckdb/json.duckdb_extension.wasm'),
      ...(commonRoot
        ? [
            join(commonRoot, '.cache/duckdb/extensions/v1.5.4/wasm_eh/json.duckdb_extension.wasm'),
            join(commonRoot, '.cache/duckdb/json.duckdb_extension.wasm'),
          ]
        : []),
    ]
    const found = candidates.find((p) => existsSync(p))
    if (found) files.set(extRel, found)
  }

  return {
    name: 'duckdb-wasm-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url?.split('?')[0] ?? '').replace(/^\/+/, '')
        const abs = files.get(pathname)
        if (!abs || req.method !== 'GET') return next()
        res.setHeader(
          'Content-Type',
          pathname.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8',
        )
        createReadStream(abs).on('error', next).pipe(res)
      })
    },
    generateBundle() {
      for (const [fileName, abs] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(abs) })
      }
    },
  }
}

function pdfjsCmapsAssets(): Plugin {
  const cmapsDir = join(repoRoot, 'node_modules/pdfjs-dist/cmaps')
  const workerPath = join(repoRoot, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs')
  const files = new Map<string, string>()

  if (existsSync(cmapsDir)) {
    for (const name of readdirSync(cmapsDir)) {
      if (!name.endsWith('.bcmap')) continue
      files.set('assets/pdfjs/cmaps/' + name, join(cmapsDir, name))
    }
  }
  if (existsSync(workerPath)) {
    files.set('assets/pdfjs/pdf.worker.min.mjs', workerPath)
  }

  return {
    name: 'pdfjs-cmaps-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url?.split('?')[0] ?? '').replace(/^\/+/, '')
        const abs = files.get(pathname)
        if (!abs || req.method !== 'GET') return next()
        res.setHeader(
          'Content-Type',
          pathname.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : 'application/octet-stream',
        )
        createReadStream(abs).on('error', next).pipe(res)
      })
    },
    generateBundle() {
      for (const [fileName, abs] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(abs) })
      }
    },
  }
}

const { name, wordmark, assistantName, defaultServerUrl, iconSet } = product
const runtime = process.env.VALUE_BRAND_SPEECH_RUNTIME
const icon = product.webIcon || product.icon
const assets = new Map<string, Buffer>()
if (icon) assets.set(icon, readFileSync(webIconPath))
if (iconSetPath) {
  for (const theme of ['light', 'dark']) {
    const dir = 'icons/' + theme + '/'
    const files = ['favicon.ico', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'maskable-512.png']
    if (theme === 'dark') files.push('icon-128.png')
    for (const file of files) assets.set(dir + file, readFileSync(join(iconSetPath, 'web', theme, file)))
    assets.set(dir + 'site.webmanifest', Buffer.from(JSON.stringify({
      name, short_name: name, id: '../../', start_url: '../../', scope: '../../', display: 'standalone',
      icons: [
        { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: 'maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    })))
  }
}
const headIcons: Record<string, string>[] = []
if (iconSet) {
  for (const [rel, file] of [['icon', 'favicon.ico'], ['apple-touch-icon', 'apple-touch-icon.png'], ['manifest', 'site.webmanifest']]) {
    headIcons.push({ rel, href: './icons/light/' + file, 'data-product-icon': file })
  }
} else if (icon) {
  headIcons.push({ rel: 'icon', href: './' + icon })
}

export default defineConfig({
  base: './',
  define: { __VB_PRODUCT__: JSON.stringify({ name, wordmark, assistantName, defaultServerUrl, icon, iconSet }) },
  worker: { plugins: () => [projectAssets()] },
  plugins: [tailwind(), projectAssets(), duckdbAssets(), pdfjsCmapsAssets(), process.env.VITE_NATIVE_CHAT === '1' && nativeGardenAssets(), runtime ? speechAssets(runtime) : undefined, {
    name: 'client-product',
    transformIndexHtml: html => ({
      html: html.replace('%PRODUCT_NAME%', name),
      tags: headIcons.map(attrs => ({ tag: 'link', attrs })),
    }),
    configureServer(server) {
      for (const [file, content] of assets) {
        server.middlewares.use('/' + file, (_req, res) => {
          const type = file.endsWith('.webmanifest') ? 'application/manifest+json' : file.endsWith('.ico') ? 'image/x-icon' : 'image/png'
          res.setHeader('Content-Type', type)
          res.end(content)
        })
      }
    },
    generateBundle() {
      for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source })
      this.emitFile({ type: 'asset', fileName: 'product.json', source: JSON.stringify(webIdentity) })
    },
  }],
  server: {
    proxy: { '/api': 'http://127.0.0.1:4310', '/connection': { target: 'ws://127.0.0.1:8000', ws: true } },
  },
  build: { sourcemap: false },
})
