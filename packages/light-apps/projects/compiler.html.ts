import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { projectLimits, type Project } from './contract.ts'
import { localPath } from './compiler.files.ts'

export type Bundle = (source: {
  path: string
  type: 'classic' | 'module' | 'css'
  contents?: string
  line?: number
}) => Promise<{ js: string; css: string }>

export async function reactPage(project: Project, bundle: Bundle) {
  const { js, css } = await bundle({ path: project.entry, type: 'module' })
  const title = project.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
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
