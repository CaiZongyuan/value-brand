import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

// Publish only the Web SDK and the explicitly staged languages, never the runtime checkout.
export function speechAssets(root: string): Plugin {
  const web = resolve(root, 'bindings/web')
  const models = { 'zh-CN': 'zh.tzf', 'en-US': 'en-ru-uk.tzf' }
  const languages = Object.entries(models).filter(([, file]) => existsSync(resolve(web, 'build/tinyasr', file)))
  if (!languages.length) throw new Error('Stage TinyASR in bindings/web/build/tinyasr first. See speech-runtime/docs/WEB.md')
  const files = new Map<string, string>()
  for (const name of [
    'browser.mjs', 'microphone.mjs', 'runtime.mjs', 'tinyasr.mjs', 'tinyasr-assets.mjs',
    'build/speech_wasm.wasm', 'build/tinyasr/tinyasr.wasm', 'build/tinyasr/worker.js', 'build/tinyasr/silero_vad.onnx',
    ...languages.map(([, file]) => 'build/tinyasr/' + file),
  ]) {
    const path = resolve(web, name)
    if (!statSync(path).isFile()) throw new Error('Missing speech asset ' + name)
    files.set('/speech-runtime/' + name, path)
  }
  return {
    name: 'speech-runtime',
    config: () => ({ define: { __VB_TINY_ASR__: JSON.stringify(languages.map(([lang]) => lang)) } }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = files.get(req.url?.split('?')[0] ?? '')
        if (!path || req.method !== 'GET') return next()
        res.setHeader('Content-Type', path.endsWith('.mjs') ? 'text/javascript' : 'application/octet-stream')
        createReadStream(path).on('error', next).pipe(res)
      })
    },
    generateBundle() {
      for (const [url, path] of files) {
        this.emitFile({ type: 'asset', fileName: url.slice(1), source: readFileSync(path) })
      }
    },
  }
}
