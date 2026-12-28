import { isBuiltin } from 'node:module'
import path from 'node:path'
import { build } from 'vite'

await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: path.join(import.meta.dirname, 'device-worker.ts'),
    target: 'node24',
    minify: true,
    outDir: path.join(import.meta.dirname, 'out'),
    emptyOutDir: false,
    rolldownOptions: {
      output: { format: 'cjs', entryFileNames: 'device-worker.cjs', codeSplitting: false },
      plugins: [{
        name: 'standalone-device-worker',
        generateBundle(_options, bundle) {
          const worker = bundle['device-worker.cjs']
          if (Object.keys(bundle).length !== 1 || worker?.type !== 'chunk') {
            this.error('Expected one standalone device-worker.cjs')
          }
          for (const specifier of [...worker.imports, ...worker.dynamicImports]) {
            if (!isBuiltin(specifier)) this.error('External worker dependency: ' + specifier)
          }
        },
      }],
    },
  },
})
