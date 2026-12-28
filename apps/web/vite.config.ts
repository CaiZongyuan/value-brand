import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
export default defineConfig({
  base: './',
  plugins: [tailwind()],
  server: {
    proxy: { '/api': 'http://127.0.0.1:4310', '/connection': { target: 'ws://127.0.0.1:8000', ws: true } },
  },
  build: { sourcemap: false },
})
