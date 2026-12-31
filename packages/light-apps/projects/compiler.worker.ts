import { build, initialize, type BuildFailure, type BuildOptions } from 'esbuild-wasm/esm/browser.js'
import wasmURL from 'esbuild-wasm/esbuild.wasm?url'
import { projectLimits, type BuildResult, type PackageLock } from './contract.ts'
import type { CompileReply, CompileRequest } from './compiler.ts'
import { projectFiles } from './compiler.files.ts'
import { reactPage, webPage, type Bundle } from './compiler.html.ts'

const encoder = new TextEncoder()

async function compile(request: CompileRequest): Promise<BuildResult> {
  const { project } = request
  const entry = project.kind === 'react' ? 'src/main.tsx' : 'index.html'
  if (project.entry !== entry || !Object.hasOwn(project.files, entry)) throw new Error(`${entry}:1 缺少工程入口`)
  const lock: PackageLock = Object.create(null)
  const files = projectFiles(request, lock)
  let initialized: Promise<void> | undefined
  let bytes = 0

  const bundle: Bundle = async ({ path, type, contents, line = 1 }) => {
    // This already runs in a same-origin worker. Avoid esbuild's nested blob worker.
    await (initialized ??= initialize({ wasmURL, worker: false }))
    const options: BuildOptions = {
      outdir: 'out', plugins: [files], platform: 'browser', target: 'es2022',
      charset: 'utf8', legalComments: 'none', jsx: 'automatic', logLevel: 'silent',
      define: { 'process.env.NODE_ENV': '"production"' },
      logOverride: {
        'unsupported-dynamic-import': 'error', 'unsupported-require-call': 'error',
        'empty-glob': 'error', 'invalid-@import': 'error', 'css-syntax-error': 'error',
      },
    }
    if (contents === undefined) options.entryPoints = [path]
    else options.stdin = {
      sourcefile: path, contents: '\n'.repeat(line - 1) + contents, loader: type === 'css' ? 'css' : 'js',
    }
    try {
      // Resolve the whole graph first (including require). Classic scripts without imports
      // must retain their top-level bindings for later scripts and HTML handlers.
      const graph = await build({ ...options, write: false, bundle: true, minify: true, metafile: true })
      const standalone = type === 'classic' && Object.values(graph.metafile.inputs).every(input =>
        !input.imports.length && !input.format)
      const result = standalone ? await build({ ...options, write: false, minifyWhitespace: true }) : graph
      let js = ''
      let css = ''
      for (const file of result.outputFiles) {
        bytes += file.contents.length
        if (bytes > projectLimits.bundleBytes) throw new Error(`${path}:${line} 应用构建结果过大`)
        if (file.path.endsWith('.css')) css = file.text.replace(/<\/(style)/gi, '<\\/$1')
        else js = file.text.replace(/<\/(script)/gi, '<\\/$1')
      }
      return { js, css }
    } catch (error) {
      const message = (error as BuildFailure).errors?.[0]
      if (!message) throw error
      const file = message.location?.file.replace(/^project:/, '') || path
      throw new Error(`${file}:${message.location?.line || line} ${message.text}`)
    }
  }

  const html = project.kind === 'react' ? await reactPage(project, bundle) : await webPage(project, bundle)
  if (encoder.encode(html).length > projectLimits.bundleBytes) throw new Error(`${entry}:1 应用构建结果过大`)
  return { html, lock }
}

self.onmessage = async ({ data }: MessageEvent<CompileRequest>) => {
  try {
    self.postMessage({ result: await compile(data) } satisfies CompileReply)
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : '无法在本机编译应用' } satisfies CompileReply)
  }
}
