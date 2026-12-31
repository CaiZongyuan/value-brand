import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { executeFunction } from './function-engine.ts'

const wasm = readFileSync(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))
parentPort!.postMessage(await executeFunction(wasm, workerData))
