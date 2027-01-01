import { build, initialize, type BuildFailure, type BuildOptions } from 'esbuild-wasm/esm/browser.js'
import wasmURL from 'esbuild-wasm/esbuild.wasm?url'
import reactSource from 'virtual:project-react'
import { REACT_RUNTIME_VERSION } from '../../app-runtime/react-runtime.ts'
import { CURRENT_SDK_VERSION } from '../../app-sdk/manifest.ts'
import { projectLimits, type BuildResult, type PackageLock } from './contract.ts'
import type { CompileReply, CompileRequest, CompilerWorkerMessage } from './compiler.ts'
import { projectFiles } from './compiler.files.ts'
import { reactPage, webPage, type Bundle } from './compiler.html.ts'

const encoder = new TextEncoder()

// Initialize esbuild-wasm ONCE per warm worker lifetime (not per build).
let initialized: Promise<void> | undefined

function ensureInitialized(): Promise<void> {
  return (initialized ??= initialize({ wasmURL, worker: false }).catch(error => {
    initialized = undefined
    throw error
  }))
}

async function sha256Hex(text: string): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

async function compile(request: CompileRequest): Promise<BuildResult> {
  const { project, externalizeReact } = request
  const entry = project.entry
  if (!Object.hasOwn(project.files, entry)) throw new Error(`${entry}:1 缺少工程入口`)
  const lock: PackageLock = Object.create(null)
  const files = projectFiles(request, lock)
  let bytes = 0

  const bundle: Bundle = async ({ path, type, contents, line = 1 }) => {
    // This already runs in a same-origin worker. Avoid esbuild's nested blob worker.
    await ensureInitialized()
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

  const useExternalReact = project.kind === 'react' && Boolean(externalizeReact)
  const html = project.kind === 'react'
    ? await reactPage(project, bundle, { externalizeReact: useExternalReact, reactRuntimeVersion: REACT_RUNTIME_VERSION })
    : await webPage(project, bundle)
  if (encoder.encode(html).length > projectLimits.bundleBytes) throw new Error(`${entry}:1 应用构建结果过大`)
  const contentDigest = await sha256Hex(html)
  return {
    html,
    lock,
    sdkVersion: CURRENT_SDK_VERSION,
    ...(contentDigest ? { contentDigest } : {}),
    ...(useExternalReact ? { reactRuntimeVersion: REACT_RUNTIME_VERSION } : {}),
  }
}

self.onmessage = async ({ data }: MessageEvent<CompilerWorkerMessage>) => {
  if ('type' in data) {
    if (data.type === 'react-runtime') {
      self.postMessage({ reactRuntime: reactSource, reactRuntimeVersion: REACT_RUNTIME_VERSION } satisfies CompileReply)
    }
    return
  }
  try {
    const result = await compile(data)
    const reply: CompileReply = data.includeReactRuntime
      ? { result, reactRuntime: reactSource, reactRuntimeVersion: REACT_RUNTIME_VERSION }
      : { result }
    self.postMessage(reply)
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : '无法在本机编译应用' } satisfies CompileReply)
  }
}
