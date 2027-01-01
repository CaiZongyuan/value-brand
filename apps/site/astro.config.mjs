import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'astro/config'
import react from '@astrojs/react'
import starlight from '@astrojs/starlight'
import tailwindcss from '@tailwindcss/vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

const rawBase = process.env.SITE_BASE || '/value-brand/'
const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`
const site = process.env.SITE_URL || 'https://caizongyuan.github.io'

// Post-build hook that hashes Starlight's deterministic `is:inline` scripts (ThemeProvider,
// SidebarRestorePoint) into each generated page's Astro <meta> CSP `script-src` without
// weakening CSP to 'unsafe-inline'.
function starlightCspInlineHash() {
  return {
    name: 'fioly-starlight-csp-inline-hash',
    hooks: {
      'astro:build:done'({ dir }) {
        const outDir = fileURLToPath(dir)
        function walk(current) {
          for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (entry.name.endsWith('.html')) patchHtml(full)
          }
        }
        function patchHtml(file) {
          const html = fs.readFileSync(file, 'utf8')
          const cspMatch = html.match(/<meta\s+http-equiv="content-security-policy"\s+content="([^"]+)"/i)
          if (!cspMatch) return

          const hashes = new Set()
          const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
          for (const m of html.matchAll(scriptRe)) {
            const attrs = m[1] || ''
            const body = m[2] || ''
            if (/\bsrc\s*=/.test(attrs)) continue
            if (/type\s*=\s*["']application\/(ld\+)?json["']/i.test(attrs)) continue
            if (!body.trim()) continue
            const digest = crypto.createHash('sha256').update(body, 'utf8').digest('base64')
            hashes.add(`'sha256-${digest}'`)
          }
          if (hashes.size === 0) return

          const currentCsp = cspMatch[1]
          const missing = [...hashes].filter((h) => !currentCsp.includes(h))
          if (missing.length === 0) return

          const updatedCsp = /script-src\s+[^;]+/i.test(currentCsp)
            ? currentCsp.replace(/(script-src\s+[^;]+)/i, `$1 ${missing.join(' ')}`)
            : `${currentCsp}; script-src 'self' ${missing.join(' ')}`

          const nextHtml = html.replace(cspMatch[0], cspMatch[0].replace(currentCsp, updatedCsp))
          fs.writeFileSync(file, nextHtml, 'utf8')
        }
        walk(outDir)
      },
    },
  }
}

export default defineConfig({
  site,
  base,
  output: 'static',
  trailingSlash: 'always',
  security: {
    csp: {
      algorithm: 'SHA-256',
      directives: [
        "default-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self'",
        "frame-src 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "base-uri 'self'",
      ],
      scriptDirective: {
        resources: ["'self'", "'wasm-unsafe-eval'"],
      },
      styleDirective: {
        resources: ["'self'", "'unsafe-inline'"],
      },
    },
  },
  integrations: [
    starlight({
      title: 'Fioly Docs',
      description: 'Documentation for Fioly and the open-source Value Brand platform.',
      favicon: '/icons/light/favicon.ico',
      disable404Route: true,
      defaultLocale: 'root',
      locales: {
        root: {
          label: 'English',
          lang: 'en',
        },
        'zh-cn': {
          label: '简体中文',
          lang: 'zh-CN',
        },
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/CaiZongyuan/value-brand',
        },
      ],
      customCss: ['./src/styles/starlight.css'],
      sidebar: [
        {
          label: 'Quick starts',
          translations: { 'zh-CN': '快速开始' },
          items: [
            { slug: 'docs' },
            { slug: 'docs/quick-start/self-host-linux' },
            { slug: 'docs/quick-start/self-host-docker' },
            { slug: 'docs/quick-start/local-dev' },
            { slug: 'docs/quick-start/white-label' },
          ],
        },
        {
          label: 'Learn',
          translations: { 'zh-CN': '核心概念' },
          items: [
            { slug: 'docs/learn/overview' },
            { slug: 'docs/learn/fio-and-conversations' },
            { slug: 'docs/learn/local-first-apps' },
            { slug: 'docs/learn/dataspace-and-groups' },
            { slug: 'docs/learn/device-execution-and-privacy' },
            { slug: 'docs/learn/control-plane-architecture' },
            { slug: 'docs/learn/business-and-community' },
          ],
        },
        {
          label: 'Guides',
          translations: { 'zh-CN': '实践指南' },
          items: [
            { slug: 'docs/guides/install-clients' },
            { slug: 'docs/guides/customize-brand-and-tokens' },
            { slug: 'docs/guides/backup-upgrade-rollback' },
            { slug: 'docs/guides/troubleshooting' },
          ],
        },
        {
          label: 'Reference',
          translations: { 'zh-CN': '参考手册' },
          items: [
            { slug: 'docs/reference/app-sdk' },
            { slug: 'docs/reference/benchmarks' },
            { slug: 'docs/reference/releases' },
          ],
        },
      ],
    }),
    react(),
    starlightCspInlineHash(),
  ],
  vite: {
    plugins: [tailwindcss()],
    resolve: {
      dedupe: ['react', 'react-dom', '@ui-sdk/core', '@ui-sdk/react'],
      alias: {
        '@vb/ui': path.join(repoRoot, 'packages', 'ui'),
        '@vb/garden': path.join(repoRoot, 'packages', 'garden'),
        '@vb/companion': path.join(repoRoot, 'packages', 'companion'),
        '@vb/agent-ui': path.join(repoRoot, 'packages', 'agent-ui'),
        '@vb/app-sdk': path.join(repoRoot, 'packages', 'app-sdk'),
        '@vb/app-sync': path.join(repoRoot, 'packages', 'app-sync'),
        '@vb/light-apps': path.join(repoRoot, 'packages', 'light-apps'),
        '@vb/artifacts-adapter': path.join(repoRoot, 'packages', 'artifacts-adapter'),
        '@vb/contracts': path.join(repoRoot, 'packages', 'contracts'),
        '@vb/web': path.join(repoRoot, 'apps', 'web'),
      },
    },
    server: {
      fs: {
        allow: [repoRoot],
      },
    },
  },
})
