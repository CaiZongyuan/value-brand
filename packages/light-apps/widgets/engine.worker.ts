import { defaultTreeAdapter, html as markup, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { EvalFlags, Intrinsics, QuickJS, type JSValueHandle } from 'quickjs-wasi'
import wasmUrl from 'quickjs-wasi/quickjs.wasm?url'
import { checkKey, checkSize, encodeState, maxDepth, WidgetError, type WidgetReply, type WidgetRequest } from './engine.ts'
import { widgetLimits, type WidgetOutput } from './types.ts'

let compiled: WebAssembly.Module | undefined

async function load() {
  if (compiled) return compiled
  // Packaged webviews may serve local assets without the WASM MIME type.
  const response = await fetch(wasmUrl)
  if (!response.ok) throw new WidgetError('无法加载本机脚本引擎')
  compiled = await WebAssembly.compile(await response.arrayBuffer())
  return compiled
}

const unsupported = new Set([
  'a', 'audio', 'base', 'embed', 'frame', 'frameset', 'iframe', 'img', 'link', 'noembed', 'noframes',
  'noscript', 'object', 'plaintext', 'style', 'template', 'video', 'xmp',
])

// Parse both static documents and render results inertly. The renderer applies its own allowlist.
function readBody(html: string, allowScript: boolean) {
  checkSize(html, widgetLimits.html, '应用页面过大')
  let open = 0
  const document = parse(html, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      onItemPush() {
        if (++open > maxDepth) throw new WidgetError('应用页面层级过深')
      },
      onItemPop() { open-- },
    },
  })
  let body: DefaultTreeAdapterTypes.Element | undefined
  let script: DefaultTreeAdapterTypes.Element | undefined
  let attributeSize = 0
  function visit(parent: DefaultTreeAdapterTypes.ParentNode, depth: number) {
    if (depth > maxDepth) throw new WidgetError('应用页面层级过深')
    for (const node of parent.childNodes) {
      if (!('tagName' in node)) continue
      const tag = node.tagName
      if (node.namespaceURI !== markup.NS.HTML || unsupported.has(tag)) throw new WidgetError('应用包含不支持的标签')
      if (tag === 'script') {
        if (!allowScript || script || !node.sourceCodeLocation?.endTag || node.attrs.some(attr =>
          attr.name !== 'type' || !/^(?:text\/javascript|application\/javascript)?$/i.test(attr.value.trim()))) {
          throw new WidgetError('只支持一个内联 JavaScript 脚本')
        }
        script = node
        continue
      }
      if (tag === 'body') body = node
      for (const { name, value } of node.attrs) {
        // HTML error recovery can copy formatting attributes many times before serialization.
        attributeSize += name.length + value.length
        if (attributeSize > widgetLimits.html) throw new WidgetError('应用页面过大')
        if (/^(?:on|src|href|action$|formaction$|http-equiv$)/.test(name) || (name === 'style' && /url\s*\(|@import/i.test(value))) {
          throw new WidgetError('应用不支持外部资源或事件属性')
        }
        if (['name', 'data-bind', 'data-input', 'data-action'].includes(name)) checkKey(value)
      }
      if (['input', 'select', 'textarea'].includes(tag) && !node.attrs.some(attr => attr.name === 'name' && attr.value.trim())) {
        throw new WidgetError('输入控件缺少 name')
      }
      visit(node, depth + 1)
    }
  }
  visit(document, 0)
  if (!body) throw new WidgetError('应用页面无效')
  if (script) defaultTreeAdapter.detachNode(script)
  const content = serialize(body)
  checkSize(content, widgetLimits.html, '应用页面过大')
  return { content, source: script && serialize(script) }
}

// Capture the intrinsics before loading the script. Reject values JSON.stringify would
// silently coerce, drop or obtain via a getter. No host callbacks enter the guest.
const serializer = `
  (() => {
    const { getPrototypeOf, getOwnPropertyDescriptor, keys, prototype } = Object
    const { isArray, prototype: arrayPrototype } = Array
    const { ownKeys } = Reflect
    const { stringify } = JSON
    const { isFinite } = Number
    delete globalThis.queueMicrotask
    delete globalThis.eval
    delete Function.prototype.constructor
    delete getPrototypeOf(function*(){}).constructor
    delete globalThis.Function
    return state => stringify(state, function(key, value) {
      const descriptor = getOwnPropertyDescriptor(this, key)
      if (!descriptor || descriptor.value !== value) throw null
      if (value === null || typeof value === 'string' || typeof value === 'boolean' || isFinite(value)) return value
      if (typeof value !== 'object') throw null
      const proto = getPrototypeOf(value)
      if (isArray(value)) {
        if (proto !== arrayPrototype || ownKeys(value).length !== value.length + 1) throw null
      } else if ((proto !== prototype && proto !== null) || ownKeys(value).length !== keys(value).length) throw null
      return value
    })
  })()
`

function readString(value: JSValueHandle, limit: number, message: string) {
  if (!value.isString || value.getProp('length').toNumber() > limit) throw new WidgetError(message)
  return value.toString()
}

async function execute(wasm: WebAssembly.Module, request: WidgetRequest, source: string) {
  let deadline = Infinity
  const vm = await QuickJS.create({
    wasm,
    memoryLimit: 8 * 1024 * 1024,
    maxStackSize: 256 * 1024,
    intrinsics: Intrinsics.EVAL | Intrinsics.JSON | Intrinsics.REGEXP | Intrinsics.MAP_SET,
    interruptHandler: () => performance.now() >= deadline,
    wasi: () => ({ fd_write: () => 8 }),
  })
  deadline = performance.now() + 200
  try {
    const result = vm.withScope(() => {
      const encode = vm.evalCode(serializer)
      const decode = vm.evalCode('JSON.parse')
      const initial = vm.callFunction(decode, vm.undefined, vm.newString(request.stateText))
      const event = vm.callFunction(decode, vm.undefined, vm.newString(request.eventText))
      vm.evalCode(source, 'widget.js', EvalFlags.STRICT)
      const update = vm.evalCode('typeof update === "function" && update')
      if (!update.isFunction) throw new WidgetError('脚本缺少 update(state, event)')
      const replacement = vm.callFunction(update, vm.undefined, initial, event)
      const next = replacement.isUndefined ? initial : replacement
      if (!next.isObject || next.isArray || next.isPromise) throw new WidgetError('update 必须同步更新普通对象')
      const encoded = vm.callFunction(encode, vm.undefined, next)
      const state = JSON.parse(readString(encoded, widgetLimits.state, '应用数据无效或过大'))
      encodeState(state)
      const render = vm.evalCode('typeof render === "undefined" ? undefined : render')
      if (render.isUndefined) return { state }
      if (!render.isFunction) throw new WidgetError('render 必须是函数')
      const output = vm.callFunction(render, vm.undefined, next)
      return { state, html: readString(output, widgetLimits.html, 'render 须同步返回限额内的 HTML 字符串') }
    })
    // Dynamic import can enqueue a job even with Promise disabled. There is no module loader.
    if (vm.executePendingJobs()) throw new WidgetError('不支持异步脚本或模块')
    if (performance.now() >= deadline) throw new WidgetError('应用脚本运行超时')
    return result
  } catch (error) {
    if (error instanceof WidgetError) throw error
    if (performance.now() >= deadline) throw new WidgetError('应用脚本运行超时')
    throw new WidgetError('请检查应用脚本和 JSON 数据格式')
  } finally {
    vm.dispose()
  }
}

export async function runEngine(request: WidgetRequest): Promise<WidgetOutput> {
  const { content, source } = readBody(request.html, true)
  if (source === undefined) return { state: JSON.parse(request.stateText), html: content }
  const output = await execute(await load(), request, source)
  return { state: output.state, html: output.html === undefined ? content : readBody(output.html, false).content }
}

self.onmessage = async ({ data }: MessageEvent<WidgetRequest>) => {
  try {
    const output = await runEngine(data)
    self.postMessage({ output } satisfies WidgetReply)
  } catch (error) {
    const message = error instanceof WidgetError ? error.message : '无法运行本机应用'
    self.postMessage({ error: message } satisfies WidgetReply)
  }
}
