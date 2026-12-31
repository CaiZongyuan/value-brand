import { checkSize, encodeState, WidgetError } from '../widgets/engine.ts'
import { projectLimits } from './contract.ts'

export const workerTimeout = 5_000
export type FunctionOutput = { result: unknown; db: Record<string, unknown> }
export type FunctionReply = FunctionOutput | { error: string; status: number }
export type FunctionRequest = { source: string; inputText: string; dbText: string }

export function prepareFunction(source: string, input: unknown, db: Record<string, unknown>): FunctionRequest {
  checkSize(source, projectLimits.fileBytes, '函数源码超过 128 KiB')
  if (!source.trim() || /[\0\p{Cs}]/u.test(source)) throw new WidgetError('函数源码无效')
  // The widget validator bounds traversal before serialization, including shared subtrees.
  // An envelope also admits scalar and array inputs without calling any user getters.
  return { source, inputText: encodeState({ input }), dbText: encodeState(db) }
}
