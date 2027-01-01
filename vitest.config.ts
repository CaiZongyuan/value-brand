import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['{apps,modules,packages,infra,scripts,tests}/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/android/**', 'apps/site/**'],
    testTimeout: 15000,
  },
})
