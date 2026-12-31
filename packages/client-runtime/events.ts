const maxFrame = 4096

function sequence(frame: string) {
  const data = frame.split(/\r\n|\r|\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5))
    .join('\n')
  if (!data) return
  try {
    const value = JSON.parse(data)
    if (Number.isSafeInteger(value?.seq) && value.seq >= 0) return value.seq as number
  } catch {
    // An invalid hint cannot advance a cursor. The next reconciliation still uses /sync.
  }
}

async function readEvents(response: Response, signal: AbortSignal, receive: (seq?: number) => void) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.body?.getReader || type !== 'text/event-stream') {
    void response.body?.cancel().catch(() => {})
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  let buffer = ''
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) return
      const frames = (buffer + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n|\r\r/)
      buffer = frames.pop()!
      if (buffer.length > maxFrame) return
      for (const frame of frames) {
        if (frame.length > maxFrame || signal.aborted) return
        const seq = sequence(frame)
        if (seq !== undefined || frame.startsWith(':')) receive(seq)
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export function followEvents(
  request: (signal: AbortSignal) => Promise<Response>,
  connected: (seq: number) => void,
  hint: (seq: number) => void,
  disconnected: () => void,
) {
  let current: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0

  async function connect() {
    if (current || retry || typeof ReadableStream === 'undefined') return
    const attempt = new AbortController()
    current = attempt
    const abort = () => attempt.abort()
    let timeout = setTimeout(abort, 15_000)
    attempt.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    let latest = -1
    try {
      const response = await request(attempt.signal)
      await readEvents(response, attempt.signal, seq => {
        if (latest >= 0) failures = 0
        if (seq !== undefined && seq > latest) {
          // The first frame (even zero) reconciles a gap across restarts and reconnects.
          if (latest < 0) connected(seq)
          else hint(seq)
          latest = seq
        }
        if (latest >= 0) {
          clearTimeout(timeout)
          timeout = setTimeout(abort, 45_000)
        }
      })
    } catch {
      // /sync continues polling independently while the stream is unavailable.
    } finally {
      attempt.abort()
      if (current === attempt) {
        current = undefined
        const delay = Math.min(30_000, 1000 * 2 ** failures)
        failures++
        retry = setTimeout(() => {
          retry = undefined
          void connect()
        }, delay)
        if (latest >= 0) disconnected()
      }
    }
  }

  return {
    connect,
    disconnect() {
      clearTimeout(retry)
      retry = undefined
      current?.abort()
      current = undefined
      failures = 0
    },
  }
}
