import { projectLimits, type AppFrame, type FrameOptions, type ProjectCall, type ProjectTest } from './contract'
import { attachFrame } from './frameTransport'

const maxMessage = projectLimits.dataBytes + 1024
const maxPending = 32
const encoder = new TextEncoder()
function fits(text: string, bytes: number) {
  return text.length <= bytes && encoder.encode(text).byteLength <= bytes
}

function validCall({ op, args }: ProjectCall) {
  if (!Array.isArray(args)) return false
  const [first, second] = args
  switch (op) {
    case 'state.get': case 'files.list': return args.length === 0
    case 'state.set': return args.length === 1 && first !== null && typeof first === 'object' && !Array.isArray(first)
    case 'db.list': case 'files.read': case 'files.remove': return args.length === 1 && typeof first === 'string'
    case 'db.get': case 'db.delete': case 'files.write':
      return args.length === 2 && typeof first === 'string' && typeof second === 'string'
    case 'db.put': return args.length === 3 && typeof first === 'string' && typeof second === 'string'
    case 'plugin': case 'server': return args.length === 2 && typeof first === 'string'
    default: return false
  }
}

function message(reason: unknown) {
  return (reason instanceof Error ? reason.message : String(reason)).slice(0, 512) || '轻应用运行失败'
}

type Request = {
  resolve: (value: string) => void
  reject: (reason: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

export async function mountFrame(container: HTMLElement, options: FrameOptions): Promise<AppFrame> {
  const { html, theme, preview, signal } = options
  signal.throwIfAborted()
  if (!fits(html, projectLimits.bundleBytes) || !html.trim()) throw new Error('轻应用 HTML 为空或超过大小限制')
  let closed = false
  let send: ((json: string) => void | Promise<void>) | undefined
  let detach: (() => void) | undefined
  let sequence = 0
  let lastCall = 0
  let calls = 0
  const pending = new Map<number, Request>()
  const destroy = () => close(new DOMException('轻应用已关闭', 'AbortError'))
  const abort = () => close(signal.reason)
  function close(reason: unknown) {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', abort)
    window.removeEventListener('pagehide', destroy)
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(reason)
    }
    pending.clear()
    detach?.()
  }
  function fail(reason: unknown) {
    if (closed) return
    close(reason)
    options.onError(message(reason))
  }
  async function post(json: string) {
    if (!send || closed) return
    try {
      await send(json)
    } catch (error) {
      fail(error)
    }
  }
  async function call(id: number, call: ProjectCall) {
    if (!validCall(call) || calls >= maxPending) {
      return post(JSON.stringify({ type: 'reply', id, error: '无效或过多的轻应用请求' }))
    }
    calls++
    try {
      const value = await options.onCall(call)
      const json = JSON.stringify({ type: 'reply', id, value })
      if (!fits(json, maxMessage)) throw new Error('轻应用响应超过大小限制')
      await post(json)
    } catch (error) {
      await post(JSON.stringify({ type: 'reply', id, error: message(error) }))
    } finally {
      calls--
    }
  }
  function receive(json: unknown) {
    if (!send || closed) return
    if (typeof json !== 'string' || !fits(json, maxMessage)) return fail(new Error('轻应用消息无效或过大'))
    let data
    try {
      data = JSON.parse(json)
    } catch {
      return fail(new Error('轻应用消息格式无效'))
    }
    if (data?.type === 'error' && typeof data.error === 'string') return fail(new Error(message(data.error)))
    if (!Number.isSafeInteger(data?.id) || data.id < 0) return
    const { id, type, op, args, error, value } = data
    if (type === 'call' && id > lastCall) {
      lastCall = id
      return void call(id, { op, args })
    }
    if (type !== 'result') return
    const request = pending.get(id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(id)
    if (typeof error === 'string') request.reject(new Error(message(error)))
    else request.resolve(typeof value === 'string' ? value.slice(0, 8192) : '')
  }
  function wait(id: number) {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => fail(new DOMException('轻应用运行超时', 'TimeoutError')), id === 0 ? 10_000 : 5_000)
      pending.set(id, { resolve, reject, timer })
    })
  }
  async function request(type: 'inspect' | 'act', step?: ProjectTest) {
    if (closed) throw new DOMException('轻应用已关闭', 'AbortError')
    if (pending.size >= maxPending) throw new Error('轻应用请求过多')
    const id = ++sequence
    const json = JSON.stringify({ type, id, step })
    if (!fits(json, projectLimits.fileBytes)) throw new Error('轻应用操作超过大小限制')
    const result = wait(id)
    void post(json)
    return result
  }

  const loaded = wait(0)
  signal.addEventListener('abort', abort, { once: true })
  window.addEventListener('pagehide', destroy)
  try {
    detach = attachFrame(container, {
      connect(transport) {
        if (closed) return
        send = transport
        void post(JSON.stringify({ type: 'init', html, theme, preview }))
      },
      receive, fail,
    })
  } catch (error) {
    fail(error)
  }
  await loaded
  signal.throwIfAborted()
  return {
    inspect: () => request('inspect'),
    act: async step => { await request('act', step) },
    destroy,
  }
}
