import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { HOST_REACT_META_NAME, REACT_RUNTIME_VERSION } from '../../app-runtime/react-runtime.ts'
import { projectLimits, type Project } from './contract.ts'

const encoder = new TextEncoder()
const MODULE_OR_REQUIRE = /(?:^|[;\n{}])\s*(?:import|export)\b|\bimport\s*\(|\brequire\s*\(/
const EXTERNAL_CSS_URL = /(?:^|[^a-zA-Z0-9_-])url\s*\(\s*(['"]?)(?!(?:data:|#|\s*['"]?\)))([^)'"]+)\1\s*\)/i

// The importer is always relative to its own root (project or one package).
export function localPath(importer: string, path: string) {
  if (!path || path.startsWith('/') || /[\\:?#\0]/.test(path)) return
  const parts = importer.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.pop()) return
    } else parts.push(part)
  }
  return parts.join('/')
}

export type Bundle = (source: {
  path: string
  type: 'classic' | 'module' | 'css'
  contents?: string
  line?: number
}) => Promise<{ js: string; css: string }>

export async function reactPage(
  project: Project,
  bundle: Bundle,
  options: { externalizeReact?: boolean; reactRuntimeVersion?: string } = {},
) {
  const { js, css } = await bundle({ path: project.entry, type: 'module' })
  const title = project.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  const runtimeMeta = options.externalizeReact
    ? `<meta name="${HOST_REACT_META_NAME}" content="${(options.reactRuntimeVersion ?? REACT_RUNTIME_VERSION).replaceAll('"', '')}">`
    : ''
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${runtimeMeta}
<title>${title}</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
}

type Element = DefaultTreeAdapterTypes.Element

function* elements(parent: DefaultTreeAdapterTypes.ParentNode): Generator<Element> {
  for (const node of parent.childNodes) {
    if (!('tagName' in node)) continue
    yield node
    yield* elements('content' in node ? node.content : node)
  }
}

export type ZeroBuildResult = { fallback: true } | { fallback: false; html: string }

/**
 * True L1 Zero-Build fast path for single-file web HTML/CSS/JS apps with zero TS/JSX/npm imports.
 * Runs pure `parse5` static URL/CSP/size validation (~1-16ms, 0 MiB WASM overhead),
 * bypassing `esbuild-wasm` and Worker instantiation completely.
 */
export function tryZeroBuildWebProject(project: Project): ZeroBuildResult {
  if (project.kind !== 'web') return { fallback: true }
  if (Object.keys(project.dependencies).length > 0) return { fallback: true }
  const { files, entry } = project
  const fileNames = Object.keys(files)
  if (fileNames.length !== 1 || !Object.hasOwn(files, entry)) return { fallback: true }
  const source = files[entry]
  if (!source.trim()) return { fallback: true }

  const document = parse(source, { sourceCodeLocationInfo: true })
  const nodes = Array.from(elements(document))
  let attributeSize = 0

  for (const node of nodes) {
    const tag = node.tagName
    const attr = (name: string) => node.attrs.find(attribute => attribute.name === name)?.value
    const location = node.sourceCodeLocation
    const at = `${entry}:${location?.startLine ?? 1}`

    if (tag === 'base') {
      throw new Error(`${at} 不支持 <base> 标签`)
    }
    if (tag === 'meta' && attr('http-equiv')?.trim().toLowerCase() === 'content-security-policy') {
      throw new Error(`${at} 不支持自定义内容安全策略`)
    }

    const script = tag === 'script'
    const link = tag === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')

    if (!link && !script && tag !== 'style') {
      for (const { name, value } of node.attrs) {
        attributeSize += name.length + value.length
        if (attributeSize > projectLimits.bundleBytes) throw new Error(`${at} 应用构建结果过大`)
        const resource = ['src', 'srcset', 'poster'].includes(name) || (name === 'href' && tag !== 'a')
          || (name === 'data' && tag === 'object')
        if (resource && !/^(?:#|data:)/i.test(value)) throw new Error(`${at} 资源须内嵌在页面中：${value}`)
        if (name === 'style') {
          if (/@import\b/i.test(value)) throw new Error(`${at} 资源须内嵌在页面中：${value}`)
          const cssUrl = EXTERNAL_CSS_URL.exec(value)
          if (cssUrl) throw new Error(`${at} 资源须内嵌在页面中：${cssUrl[2]}`)
        }
      }
      continue
    }

    const src = link ? attr('href') : attr('src')
    const type = attr('type')?.trim().toLowerCase() ?? ''

    if (link) {
      const target = localPath(entry, src?.trim() ?? '')
      if (!target || !Object.hasOwn(files, target)) throw new Error(`${at} 找不到本机文件：${src ?? ''}`)
      return { fallback: true }
    }

    if (script && type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) {
      if (src !== undefined) throw new Error(`${at} 不支持的脚本类型：${type}`)
      if (/^(?:text|application)\/(?:type|jsx|tsx)/i.test(type)) return { fallback: true }
      continue // e.g. inline application/json data
    }

    if (!location?.endTag || node.namespaceURI !== html.NS.HTML) {
      throw new Error(`${at} 请检查 <${tag}> 标签`)
    }

    if (script) {
      if (src !== undefined) {
        const target = localPath(entry, src.trim())
        if (!target || !Object.hasOwn(files, target)) throw new Error(`${at} 找不到本机文件：${src}`)
        return { fallback: true }
      }
      if (type === 'module' || attr('lang')) return { fallback: true }
      const jsText = serialize(node)
      if (MODULE_OR_REQUIRE.test(jsText)) return { fallback: true }
      try {
        // Parse-only check (function is never invoked) to catch JS syntax errors or TS/JSX syntax.
        new Function(jsText)
      } catch (error) {
        if (error instanceof SyntaxError) return { fallback: true }
        // If host CSP blocks Function construction (EvalError), continue pure parse5 L1 zero-build.
      }
    } else if (tag === 'style') {
      const cssText = serialize(node)
      if (/@import\b/i.test(cssText)) return { fallback: true }
      const cssUrl = EXTERNAL_CSS_URL.exec(cssText)
      if (cssUrl) throw new Error(`${at} 资源须内嵌在页面中：${cssUrl[2]}`)
    }
  }

  const output = serialize(document)
  if (encoder.encode(output).byteLength > projectLimits.bundleBytes) {
    throw new Error(`${entry}:1 应用构建结果过大`)
  }
  return { fallback: false, html: output }
}

export async function webPage(project: Project, bundle: Bundle) {
  const { files, entry } = project
  const document = parse(files[entry], { sourceCodeLocationInfo: true })
  const nodes = Array.from(elements(document))
  const head = nodes.find(node => node.tagName === 'head')!
  const body = nodes.find(node => node.tagName === 'body')
  const deferred: Element[] = []
  let attributeSize = 0
  for (const node of nodes) {
    const tag = node.tagName
    const attr = (name: string) => node.attrs.find(attribute => attribute.name === name)?.value
    const location = node.sourceCodeLocation
    const at = `${entry}:${location?.startLine ?? 1}`
    const script = tag === 'script'
    const link = tag === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')
    if (!link && !script && tag !== 'style') {
      for (const { name, value } of node.attrs) {
        // HTML error recovery can copy the same formatting attributes many times.
        attributeSize += name.length + value.length
        if (attributeSize > projectLimits.bundleBytes) throw new Error(`${at} 应用构建结果过大`)
        const resource = ['src', 'srcset', 'poster'].includes(name) || (name === 'href' && tag !== 'a')
          || (name === 'data' && tag === 'object')
        if (resource && !/^(?:#|data:)/i.test(value)) throw new Error(`${at} 资源须内嵌在页面中：${value}`)
      }
      continue
    }
    const src = link ? attr('href') : attr('src')
    const type = attr('type')?.trim().toLowerCase() ?? ''
    if (script && type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) {
      if (src !== undefined) throw new Error(`${at} 不支持的脚本类型：${type}`)
      continue // e.g. inline application/json data
    }
    if ((!link && !location?.endTag) || node.namespaceURI !== html.NS.HTML) {
      throw new Error(`${at} 请检查 <${tag}> 标签`)
    }
    const path = src === undefined && !link ? entry : localPath(entry, src?.trim() ?? '')
    if (!path || !Object.hasOwn(files, path)) throw new Error(`${at} 找不到本机文件：${src ?? ''}`)
    const { js, css } = await bundle({
      path, type: script ? (type === 'module' ? 'module' : 'classic') : 'css',
      contents: src === undefined ? serialize(node) : undefined,
      line: src === undefined ? location?.startTag?.endLine : 1,
    })
    node.childNodes = []
    node.attrs = node.attrs.filter(({ name }) => !['src', 'href', 'rel', 'integrity', 'crossorigin'].includes(name))
    if (link) node.tagName = node.nodeName = 'style'
    tree.insertText(node, script ? js : css)
    if (script && css) {
      const style = tree.createElement('style', html.NS.HTML, [])
      tree.insertText(style, css)
      tree.appendChild(head, style)
    }
    // An inlined classic script loses the browser's native defer behavior.
    if (script && src && type !== 'module' && attr('defer') !== undefined) deferred.push(node)
  }
  for (const node of deferred) {
    // Template contents belong to a separate fragment and must stay inert.
    let parent = node.parentNode
    while (parent && 'parentNode' in parent) parent = parent.parentNode
    if (parent !== document) continue
    tree.detachNode(node)
    tree.appendChild(body ?? head, node)
  }
  return serialize(document)
}
