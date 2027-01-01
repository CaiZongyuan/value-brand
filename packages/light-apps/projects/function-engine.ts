import { EvalFlags, Intrinsics, QuickJS, type JSValueHandle } from 'quickjs-wasi'
import { checkSize, encodeState, WidgetError } from '../widgets/engine.ts'
import { widgetLimits } from '../widgets/types.ts'
import type { FunctionReply, FunctionRequest } from './function-data.ts'

// Keep the serializer in a private handle. Guest code can replace globals and prototypes.
// Reject properties which JSON.stringify would silently drop, read via a getter or coerce.
const serializer = `
  (() => {
    const { getPrototypeOf, getOwnPropertyDescriptor, keys, prototype, hasOwn } = Object
    const { isArray, prototype: arrayPrototype } = Array
    const { ownKeys } = Reflect
    const { stringify } = JSON
    const { isFinite } = Number
    delete globalThis.queueMicrotask
    delete globalThis.eval
    Function.prototype.constructor = undefined
    delete Function.prototype.toString
    delete getPrototypeOf(function*(){}).constructor
    delete globalThis.Function
    return data => stringify(data, function(key, value) {
      const field = getOwnPropertyDescriptor(this, key)
      if (!field || !hasOwn(field, 'value') || field.value !== value) throw null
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

function readJson(value: JSValueHandle) {
  const message = '函数输出超过 64 KiB'
  if (!value.isString || value.getProp('length').toNumber() > widgetLimits.state) throw new WidgetError(message)
  const text = value.toString()
  checkSize(text, widgetLimits.state, message)
  return JSON.parse(text)
}

export async function executeFunction(wasm: BufferSource | WebAssembly.Module, request: FunctionRequest): Promise<FunctionReply> {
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
    const output = vm.withScope(() => {
      const encode = vm.evalCode(serializer)
      const parse = vm.evalCode('JSON.parse')
      const input = vm.callFunction(parse, vm.undefined, vm.newString(request.inputText)).getProp('input')
      const state = vm.callFunction(parse, vm.undefined, vm.newString(request.dbText))
      vm.evalCode(request.source, 'function.js', EvalFlags.STRICT)
      const handle = vm.evalCode('typeof handle === "function" && handle')
      if (!handle.isFunction) throw new WidgetError('请定义同步函数 handle(input, db)')
      const value = vm.callFunction(handle, vm.undefined, input, state)
      if (value.isPromise || value.isUndefined) throw new WidgetError('handle 须同步返回 JSON')
      const result = readJson(vm.callFunction(encode, vm.undefined, value))
      const db = readJson(vm.callFunction(encode, vm.undefined, state))
      encodeState({ result })
      encodeState(db)
      return { result, db }
    })
    // Dynamic import can queue a job even without a module loader or Promise intrinsics.
    if (vm.executePendingJobs()) throw new WidgetError('不支持异步函数或模块')
    if (performance.now() >= deadline) return { error: '函数运行超时', status: 408 }
    return output
  } catch (error) {
    if (performance.now() >= deadline) return { error: '函数运行超时', status: 408 }
    // Do not return guest exceptions: their message or stack can contain private data.
    return { error: error instanceof WidgetError ? error.message : '请检查函数源码和 JSON 数据格式', status: 422 }
  } finally {
    vm.dispose()
  }
}
