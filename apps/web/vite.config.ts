import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { iconSetPath, product, webIconPath, webIdentity } from '../../products/config.ts'
import { projectAssets } from './project-assets.ts'
import { speechAssets } from './speechAssets.ts'
import { nativeGardenAssets } from '../mobile/garden-assets.ts'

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
  plugins: [tailwind(), projectAssets(), process.env.VITE_NATIVE_CHAT === '1' && nativeGardenAssets(), runtime ? speechAssets(runtime) : undefined, {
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
