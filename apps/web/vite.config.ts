import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { iconPath, product, webIdentity } from '../../products/config.ts'
import { speechAssets } from './speechAssets.ts'

const { name, defaultServerUrl } = product
const runtime = process.env.VALUE_BRAND_SPEECH_RUNTIME
const icon = iconPath && 'data:image/png;base64,' + readFileSync(iconPath).toString('base64')

export default defineConfig({
  base: './',
  define: { __VB_PRODUCT__: JSON.stringify({ name, defaultServerUrl, icon }) },
  plugins: [tailwind(), runtime ? speechAssets(runtime) : undefined, {
    name: 'client-product',
    transformIndexHtml: html => html.replace('%PRODUCT_NAME%', name),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'product.json', source: JSON.stringify(webIdentity) })
    },
  }],
  server: {
    proxy: { '/api': 'http://127.0.0.1:4310', '/connection': { target: 'ws://127.0.0.1:8000', ws: true } },
  },
  build: { sourcemap: false },
})
