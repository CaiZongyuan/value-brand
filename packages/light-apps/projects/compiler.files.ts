import type { Loader, Plugin } from 'esbuild-wasm'
import reactSource from 'virtual:project-react'
import { HOST_REACT_GLOBAL } from '../../app-runtime/react-runtime.ts'
import type { CompileRequest } from './compiler.ts'
import { localPath } from './compiler.html.ts'
import type { PackageLock } from './contract.ts'

export { localPath }

const builtins = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'])
const extensions = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css']
const loaders = new Map<string, Loader>([
  ['.tsx', 'tsx'], ['.ts', 'ts'], ['.mts', 'ts'], ['.cts', 'ts'], ['.jsx', 'jsx'],
  ['.js', 'js'], ['.mjs', 'js'], ['.cjs', 'js'], ['.json', 'json'], ['.css', 'css'], ['.svg', 'dataurl'],
])

function findFile(files: Record<string, string>, path: string | undefined) {
  if (path === undefined) return
  if (Object.hasOwn(files, path)) return path
  for (const base of [path, path ? path + '/index' : 'index']) {
    for (const ext of extensions) if (Object.hasOwn(files, base + ext)) return base + ext
  }
  // TypeScript projects often spell imports using the emitted .js extension.
  if (path.endsWith('.js')) {
    for (const ext of ['.ts', '.tsx']) {
      const source = path.slice(0, -3) + ext
      if (Object.hasOwn(files, source)) return source
    }
  }
}

export function projectFiles({ project, packages, externalizeReact }: CompileRequest, lock: PackageLock): Plugin {
  return {
    name: 'project-files',
    setup(build) {
      // Always answer resolution, including failures. Never delegate to the file resolver.
      build.onResolve({ filter: /.*/ }, args => {
        const { path, importer, kind, namespace } = args
        if (kind === 'url-token' && /^(?:data:|#)/i.test(path)) return { path, external: true }
        const relative = /^\.{1,2}(?:\/|$)/.test(path)
        const missing = { errors: [{ text: `找不到本机文件：${path}` }] }
        if (relative || kind === 'entry-point' || kind === 'import-rule' || kind === 'url-token') {
          const npm = namespace.startsWith('npm/')
          const owner = npm ? packages[namespace.slice(4)] : project
          const file = findFile(owner.files, localPath(importer, path))
          if (file) return { namespace: npm ? namespace : 'project', path: file }
          // CSS @import accepts both bare relative filenames and package paths.
          if (relative || kind !== 'import-rule') return missing
        }

        if (namespace === 'builtin' || builtins.has(path)) return { namespace: 'builtin', path }
        const match = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/(.+))?$/.exec(path)
        const name = match?.[1]
        if (!name || !Object.hasOwn(project.dependencies, name) || !Object.hasOwn(packages, name)) {
          return { errors: [{ text: `依赖未声明或未下载：${path}` }] }
        }
        const { entry, files, version, integrity } = packages[name]
        const file = findFile(files, localPath('', match[2] ?? entry))
        if (!file) return missing
        lock[name] = { version, integrity }
        return { namespace: 'npm/' + name, path: file }
      })

      build.onLoad({ filter: /.*/ }, ({ namespace, path }) => {
        if (namespace === 'builtin') {
          if (externalizeReact && path !== 'runtime') {
            // L2 externalized React: bind to host-injected window.__VB_REACT__ preamble (~22.7x smaller bundles).
            const contents = `const rt = globalThis[${JSON.stringify(HOST_REACT_GLOBAL)}];` +
              `if (!rt || !rt[${JSON.stringify(path)}]) throw new Error("Missing host React runtime: " + ${JSON.stringify(path)});` +
              `module.exports = rt[${JSON.stringify(path)}];`
            return { contents, loader: 'js' }
          }
          // Standalone inline fallback: all import styles and the automatic JSX transform share one React instance.
          const contents = path === 'runtime' ? reactSource : `module.exports = require("runtime")[${JSON.stringify(path)}]`
          return { contents, loader: 'js' }
        }
        const files = namespace === 'project' ? project.files : packages[namespace.slice(4)].files
        const loader = loaders.get(path.slice(path.lastIndexOf('.')))
        if (!loader) return { errors: [{ text: `不支持的文件类型：${path}` }] }
        return { contents: files[path], loader }
      })
    },
  }
}
