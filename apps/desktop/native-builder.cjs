const { createHash } = require('node:crypto')
const path = require('node:path')
const esbuild = require('esbuild')
const { defaultTreeAdapter: tree, html: htmlNs, parse, serialize } = require('parse5')

const VIRTUAL_WORKING_DIR = path.parse(process.cwd()).root

const REACT_GLOBAL = '__VB_REACT__'
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024
const MAX_FILES = 48
const MAX_FILE_BYTES = 128 * 1024

const EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css']
const LOADERS = new Map([
  ['.tsx', 'tsx'],
  ['.ts', 'ts'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.jsx', 'jsx'],
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js'],
  ['.json', 'json'],
  ['.css', 'css'],
  ['.svg', 'dataurl'],
])

const REACT_SHIMS = Object.freeze({
  react: `const r = window.${REACT_GLOBAL}; if (!r) throw new Error("Missing window.${REACT_GLOBAL}"); module.exports = r["react"] || r.React || r;`,
  'react/jsx-runtime': `const r = window.${REACT_GLOBAL}; if (!r) throw new Error("Missing window.${REACT_GLOBAL}"); module.exports = r["react/jsx-runtime"] || r.jsxRuntime;`,
  'react/jsx-dev-runtime': `const r = window.${REACT_GLOBAL}; if (!r) throw new Error("Missing window.${REACT_GLOBAL}"); module.exports = r["react/jsx-dev-runtime"] || r["react/jsx-runtime"] || r.jsxRuntime;`,
  'react-dom': `const r = window.${REACT_GLOBAL}; if (!r) throw new Error("Missing window.${REACT_GLOBAL}"); module.exports = r["react-dom"] || r.ReactDOM;`,
  'react-dom/client': `const r = window.${REACT_GLOBAL}; if (!r) throw new Error("Missing window.${REACT_GLOBAL}"); module.exports = r["react-dom/client"] || r.ReactDOMClient;`,
})

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function localPath(importer, target) {
  if (typeof target !== 'string' || !target || target.startsWith('/') || /[\\:?#\0]/.test(target)) {
    return undefined
  }
  const parts = typeof importer === 'string' && importer ? importer.split('/').slice(0, -1) : []
  for (const part of target.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.pop()) return undefined
    } else {
      parts.push(part)
    }
  }
  return parts.join('/')
}

function findFile(files, candidate) {
  if (candidate === undefined) return undefined
  if (Object.hasOwn(files, candidate)) return candidate
  for (const base of [candidate, candidate ? `${candidate}/index` : 'index']) {
    for (const ext of EXTENSIONS) {
      if (Object.hasOwn(files, base + ext)) return base + ext
    }
  }
  if (candidate.endsWith('.js')) {
    for (const ext of ['.ts', '.tsx']) {
      const source = candidate.slice(0, -3) + ext
      if (Object.hasOwn(files, source)) return source
    }
  }
  return undefined
}

function normalizeFilesMap(rawFiles, label) {
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    throw new Error(`Invalid ${label} files map`)
  }
  const keys = Object.keys(rawFiles).sort()
  if (keys.length === 0 || keys.length > MAX_FILES) {
    throw new Error(`${label} must contain 1..${MAX_FILES} files`)
  }
  const normalized = Object.create(null)
  let totalBytes = 0
  for (const key of keys) {
    const clean = localPath('', key)
    if (!clean || clean !== key) {
      throw new Error(`Invalid file path: ${key}`)
    }
    const content = rawFiles[key]
    if (typeof content !== 'string') {
      throw new Error(`File content must be a string: ${key}`)
    }
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MAX_FILE_BYTES) {
      throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes: ${key}`)
    }
    totalBytes += bytes
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new Error('Total project source exceeds size limit')
    }
    normalized[key] = content
  }
  return normalized
}

function createVirtualPlugin(project, packages, lock, externalizeReact) {
  return {
    name: 'fioly-native-virtual-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        const { path: spec, importer, kind, namespace } = args
        if (kind === 'url-token' && /^(?:data:|#)/i.test(spec)) {
          return { path: spec, external: true }
        }
        const relative = /^\.{1,2}(?:\/|$)/.test(spec)
        const missing = { errors: [{ text: `找不到本机文件：${spec}` }] }
        if (relative || kind === 'entry-point' || kind === 'import-rule' || kind === 'url-token') {
          const isNpm = namespace.startsWith('npm/')
          const owner = isNpm ? packages[namespace.slice(4)] : project
          const resolved = findFile(owner.files, localPath(importer, spec))
          if (resolved) return { namespace: isNpm ? namespace : 'project', path: resolved }
          if (relative || kind !== 'import-rule') return missing
        }

        if (externalizeReact && Object.hasOwn(REACT_SHIMS, spec)) {
          return { namespace: 'vb-react-external', path: spec }
        }

        const match = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/(.+))?$/.exec(spec)
        const pkgName = match?.[1]
        if (
          !pkgName ||
          !Object.hasOwn(project.dependencies, pkgName) ||
          !Object.hasOwn(packages, pkgName)
        ) {
          return { errors: [{ text: `依赖未声明或未下载：${spec}` }] }
        }
        const pkg = packages[pkgName]
        const resolved = findFile(pkg.files, localPath('', match[2] ?? pkg.entry))
        if (!resolved) return missing
        lock[pkgName] = { version: pkg.version, integrity: pkg.integrity }
        return { namespace: `npm/${pkgName}`, path: resolved }
      })

      build.onLoad({ filter: /.*/ }, ({ namespace, path: filePath }) => {
        if (namespace === 'vb-react-external') {
          return { contents: REACT_SHIMS[filePath], loader: 'js' }
        }
        const files = namespace === 'project' ? project.files : packages[namespace.slice(4)].files
        const dot = filePath.lastIndexOf('.')
        const loader = dot >= 0 ? LOADERS.get(filePath.slice(dot)) : undefined
        if (!loader) {
          return { errors: [{ text: `不支持的文件类型：${filePath}` }] }
        }
        return { contents: files[filePath], loader }
      })
    },
  }
}

function* walkElements(parent) {
  for (const node of parent.childNodes || []) {
    if (!('tagName' in node)) continue
    yield node
    yield* walkElements('content' in node ? node.content : node)
  }
}

async function renderWebPage(project, bundle) {
  const { files, entry } = project
  const document = parse(files[entry], { sourceCodeLocationInfo: true })
  const nodes = Array.from(walkElements(document))
  const head = nodes.find(node => node.tagName === 'head')
  const body = nodes.find(node => node.tagName === 'body')
  const deferred = []
  let attributeSize = 0
  let totalJs = ''
  let totalCss = ''

  for (const node of nodes) {
    const tag = node.tagName
    const attr = name => node.attrs.find(attribute => attribute.name === name)?.value
    const location = node.sourceCodeLocation
    const at = `${entry}:${location?.startLine ?? 1}`
    const isScript = tag === 'script'
    const isStylesheet = tag === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')
    if (!isStylesheet && !isScript && tag !== 'style') {
      for (const { name, value } of node.attrs) {
        attributeSize += name.length + value.length
        if (attributeSize > MAX_BUNDLE_BYTES) throw new Error(`${at} 应用构建结果过大`)
        const isResource =
          ['src', 'srcset', 'poster'].includes(name) ||
          (name === 'href' && tag !== 'a') ||
          (name === 'data' && tag === 'object')
        if (isResource && !/^(?:#|data:)/i.test(value)) {
          throw new Error(`${at} 资源须内嵌在页面中：${value}`)
        }
      }
      continue
    }
    const src = isStylesheet ? attr('href') : attr('src')
    const type = attr('type')?.trim().toLowerCase() ?? ''
    if (isScript && type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) {
      if (src !== undefined) throw new Error(`${at} 不支持的脚本类型：${type}`)
      continue
    }
    if ((!isStylesheet && !location?.endTag) || node.namespaceURI !== htmlNs.NS.HTML) {
      throw new Error(`${at} 请检查 <${tag}> 标签`)
    }
    const targetPath = src === undefined && !isStylesheet ? entry : localPath(entry, src?.trim() ?? '')
    if (!targetPath || !Object.hasOwn(files, targetPath)) {
      throw new Error(`${at} 找不到本机文件：${src ?? ''}`)
    }
    const { js, css } = await bundle({
      path: targetPath,
      type: isScript ? (type === 'module' ? 'module' : 'classic') : 'css',
      contents: src === undefined ? serialize(node) : undefined,
      line: src === undefined ? location?.startTag?.endLine : 1,
    })
    totalJs += js
    totalCss += css
    node.childNodes = []
    node.attrs = node.attrs.filter(({ name }) => !['src', 'href', 'rel', 'integrity', 'crossorigin'].includes(name))
    if (isStylesheet) node.tagName = node.nodeName = 'style'
    tree.insertText(node, isScript ? js : css)
    if (isScript && css && head) {
      const style = tree.createElement('style', htmlNs.NS.HTML, [])
      tree.insertText(style, css)
      tree.appendChild(head, style)
    }
    if (isScript && src && type !== 'module' && attr('defer') !== undefined) deferred.push(node)
  }

  for (const node of deferred) {
    let parent = node.parentNode
    while (parent && 'parentNode' in parent) parent = parent.parentNode
    if (parent !== document) continue
    tree.detachNode(node)
    if (body || head) tree.appendChild(body || head, node)
  }

  return { html: serialize(document), js: totalJs, css: totalCss }
}

function escapeTitle(title) {
  return String(title || 'App').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function sortedLock(lock) {
  const ordered = {}
  for (const key of Object.keys(lock).sort()) {
    ordered[key] = lock[key]
  }
  return ordered
}

async function buildProject(request) {
  if (!request || typeof request !== 'object') {
    throw new Error('Invalid build request')
  }
  const rawProject = request.project
  if (!rawProject || typeof rawProject !== 'object') {
    throw new Error('Missing project in build request')
  }
  const kind = rawProject.kind === 'web' ? 'web' : rawProject.kind === 'react' ? 'react' : null
  if (!kind) {
    throw new Error(`Unsupported project kind: ${String(rawProject.kind)}`)
  }
  const entry = localPath('', rawProject.entry)
  if (!entry || entry !== rawProject.entry) {
    throw new Error('Invalid project entry')
  }
  const files = normalizeFilesMap(rawProject.files, 'project')
  if (!Object.hasOwn(files, entry)) {
    throw new Error(`${entry}:1 缺少工程入口`)
  }

  const dependencies =
    rawProject.dependencies && typeof rawProject.dependencies === 'object' && !Array.isArray(rawProject.dependencies)
      ? rawProject.dependencies
      : {}

  const rawPackages = request.packages && typeof request.packages === 'object' ? request.packages : {}
  const packages = Object.create(null)
  for (const name of Object.keys(rawPackages).sort()) {
    const pkg = rawPackages[name]
    if (!pkg || typeof pkg !== 'object') continue
    packages[name] = {
      entry: String(pkg.entry || 'index.js'),
      version: String(pkg.version || ''),
      integrity: String(pkg.integrity || ''),
      files: normalizeFilesMap(pkg.files, `package ${name}`),
    }
  }

  const project = {
    kind,
    title: typeof rawProject.title === 'string' ? rawProject.title : 'App',
    entry,
    files,
    dependencies,
  }
  const externalizeReact = request.externalizeReact !== false
  const lock = Object.create(null)
  const plugin = createVirtualPlugin(project, packages, lock, externalizeReact)
  let accumulatedBytes = 0

  const bundle = async ({ path: targetPath, type, contents, line = 1 }) => {
    const baseOptions = {
      absWorkingDir: VIRTUAL_WORKING_DIR,
      outdir: 'out',
      plugins: [plugin],
      platform: 'browser',
      target: 'es2022',
      format: type === 'css' ? undefined : 'iife',
      charset: 'utf8',
      legalComments: 'none',
      sourcemap: false,
      treeShaking: true,
      jsx: 'automatic',
      logLevel: 'silent',
      define: { 'process.env.NODE_ENV': '"production"' },
      logOverride: {
        'unsupported-dynamic-import': 'error',
        'unsupported-require-call': 'error',
        'empty-glob': 'error',
        'invalid-@import': 'error',
        'css-syntax-error': 'error',
      },
    }
    if (contents === undefined) {
      baseOptions.entryPoints = [targetPath]
    } else {
      baseOptions.stdin = {
        sourcefile: targetPath,
        contents: '\n'.repeat(Math.max(0, line - 1)) + contents,
        loader: type === 'css' ? 'css' : 'js',
      }
    }

    try {
      const graph = await esbuild.build({
        ...baseOptions,
        write: false,
        bundle: true,
        minify: true,
        metafile: true,
      })
      const standalone =
        type === 'classic' &&
        Object.values(graph.metafile.inputs).every(input => !input.imports.length && !input.format)
      const result = standalone
        ? await esbuild.build({ ...baseOptions, write: false, minifyWhitespace: true })
        : graph
      const sortedOutputs = [...result.outputFiles].sort((a, b) => a.path.localeCompare(b.path))
      let js = ''
      let css = ''
      for (const file of sortedOutputs) {
        accumulatedBytes += file.contents.length
        if (accumulatedBytes > MAX_BUNDLE_BYTES) {
          throw new Error(`${targetPath}:${line} 应用构建结果过大`)
        }
        if (file.path.endsWith('.css')) css = file.text.replace(/<\/(style)/gi, '<\\/$1')
        else js = file.text.replace(/<\/(script)/gi, '<\\/$1')
      }
      return { js, css }
    } catch (error) {
      const first = error?.errors?.[0]
      if (!first) throw error
      const file = first.location?.file?.replace(/^project:/, '') || targetPath
      throw new Error(`${file}:${first.location?.line || line} ${first.text}`)
    }
  }

  let html
  let js
  let css
  if (kind === 'react') {
    const out = await bundle({ path: entry, type: 'module' })
    js = out.js
    css = out.css
    const title = escapeTitle(project.title)
    html =
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${title}</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
  } else {
    const out = await renderWebPage(project, bundle)
    html = out.html
    js = out.js
    css = out.css
  }

  const bytes = Buffer.byteLength(html, 'utf8')
  if (bytes > MAX_BUNDLE_BYTES) {
    throw new Error(`${entry}:1 应用构建结果过大`)
  }
  return {
    html,
    js,
    css,
    sha256: sha256Hex(html),
    lock: sortedLock(lock),
    bytes,
    externalizedReact: externalizeReact,
  }
}

module.exports = {
  MAX_BUNDLE_BYTES,
  REACT_GLOBAL,
  REACT_SHIMS,
  buildProject,
}
