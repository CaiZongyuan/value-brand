import wasmUrl from 'quickjs-wasi/quickjs.wasm?url'
import type { FunctionReply, FunctionRequest } from './function-data.ts'
import { executeFunction } from './function-engine.ts'

self.onmessage = async ({ data }: MessageEvent<FunctionRequest>) => {
  try {
    const response = await fetch(wasmUrl)
    if (!response.ok) throw new Error()
    self.postMessage(await executeFunction(await response.arrayBuffer(), data))
  } catch {
    self.postMessage({ error: '无法运行本机函数', status: 503 } satisfies FunctionReply)
  }
}
