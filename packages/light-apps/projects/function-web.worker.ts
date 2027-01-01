import wasmUrl from 'quickjs-wasi/quickjs.wasm?url'
import type { FunctionReply, FunctionRequest } from './function-data.ts'
import { executeFunction } from './function-engine.ts'

// Compile and cache QuickJS WASM module once per warm worker.
// Each execution still creates and disposes a fresh QuickJS VM context with strict heap/stack/time limits.
let compiled: Promise<WebAssembly.Module> | undefined

function loadModule(): Promise<WebAssembly.Module> {
  return (compiled ??= fetch(wasmUrl).then(async response => {
    if (!response.ok) throw new Error()
    return WebAssembly.compile(await response.arrayBuffer())
  }).catch(error => {
    compiled = undefined
    throw error
  }))
}

self.onmessage = async ({ data }: MessageEvent<FunctionRequest>) => {
  try {
    const module = await loadModule()
    self.postMessage(await executeFunction(module, data))
  } catch {
    self.postMessage({ error: '无法运行本机函数', status: 503 } satisfies FunctionReply)
  }
}
