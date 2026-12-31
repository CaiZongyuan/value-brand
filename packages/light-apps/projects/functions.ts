import { prepareFunction, workerTimeout, type FunctionOutput, type FunctionReply } from './function-data.ts'

let running = false

export async function runLocalFunction(
  source: string, input: unknown, db: Record<string, unknown>, signal: AbortSignal,
): Promise<FunctionOutput> {
  signal.throwIfAborted()
  if (!globalThis.Worker) throw new Error('此设备不支持本机函数')
  if (running) throw new Error('本机函数繁忙，请稍后重试')
  const request = prepareFunction(source, input, db)
  const worker = new Worker(new URL('./function-web.worker.ts', import.meta.url), { type: 'module' })
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(workerTimeout)])
  running = true
  try {
    const reply = await new Promise<FunctionReply>((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data)
      worker.onerror = worker.onmessageerror = () => reject(new Error('无法运行本机函数'))
      lifetime.addEventListener('abort', () => reject(lifetime.reason), { once: true })
      worker.postMessage(request)
    })
    lifetime.throwIfAborted()
    if ('error' in reply) throw new Error(reply.error)
    return reply
  } finally {
    worker.terminate()
    running = false
  }
}
