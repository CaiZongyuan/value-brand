import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules, isBuiltin } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import * as esbuild from 'esbuild'

const repoRoot = resolve(import.meta.dirname, '..')
const entryPoint = join(repoRoot, 'apps', 'runtime-worker', 'worker.ts')
const outFile = join(repoRoot, 'dist', 'pi-worker.min.mjs')

mkdirSync(dirname(outFile), { recursive: true })

const nodeExternals = new Set(['node:*', 'bun:sqlite'])
for (const mod of builtinModules) {
  const bare = mod.startsWith('node:') ? mod.slice(5) : mod
  nodeExternals.add(bare)
  nodeExternals.add(`node:${bare}`)
}

const result = await esbuild.build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  treeShaking: true,
  metafile: true,
  external: [...nodeExternals],
  banner: {
    js: [
      '// Fioly on-demand Pi Runtime Worker (standalone ESM bundle)',
      "import { createRequire as __fiolyCreateRequire } from 'node:module';",
      'const require = __fiolyCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
})

const outRel = relative(repoRoot, outFile).replaceAll('\\', '/')
const outputMeta = result.metafile?.outputs[outRel] ??
  Object.values(result.metafile?.outputs ?? {})[0]

if (!outputMeta) {
  throw new Error('esbuild did not produce output metadata for dist/pi-worker.min.mjs')
}

const disallowedExternals = []
for (const imp of outputMeta.imports) {
  if (imp.external && imp.path !== 'bun:sqlite' && !isBuiltin(imp.path)) {
    disallowedExternals.push(imp.path)
  }
}

if (disallowedExternals.length > 0) {
  throw new Error(
    `Standalone worker bundle must have zero non-builtin externals, found: ${disallowedExternals.join(', ')}`,
  )
}

const content = readFileSync(outFile)
const sizeBytes = statSync(outFile).size
const sizeKiB = (sizeBytes / 1024).toFixed(1)
const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(2)
const sha256 = createHash('sha256').update(content).digest('hex')

console.log(`Built ${outRel}`)
console.log(`  Size:   ${sizeBytes.toLocaleString('en-US')} bytes (${sizeKiB} KiB / ${sizeMiB} MiB)`)
console.log(`  SHA256: ${sha256}`)
console.log(`  Inputs: ${Object.keys(outputMeta.inputs).length} modules bundled, 0 non-builtin externals`)
