import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

export default defineConfig({
  resolve: {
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
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    testTimeout: 15000,
  },
})
