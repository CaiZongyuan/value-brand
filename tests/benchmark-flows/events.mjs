import { get } from 'node:http'
import { createRequire } from 'node:module'
import { now } from './metrics.mjs'

// Mark receipt at frame parsing, even if the POST response hasn't reached this driver yet.
function observer(account, problem) {
  const frames = []
  let pending
  function resolve() {
    if (!pending) return
    const match = frames.find(frame => frame.seq >= pending.target)
    if (match || stream.closedAt) pending.finish(match)
  }
  const stream = {
    account, frames, last: -1,
    record(data) {
      if (!data || Object.keys(data).length !== 1 || !Number.isSafeInteger(data.seq) || data.seq < 0) {
        problem('invalid frame')
        return
      }
      if (data.seq <= stream.last) problem('non-increasing frame')
      stream.last = Math.max(stream.last, data.seq)
      frames.push({ seq: data.seq, at: now() })
      resolve()
    },
    end() {
      stream.closedAt ??= now()
      resolve()
    },
    until(target, timeout = 8000) {
      return new Promise(done => {
        const timer = setTimeout(() => pending.finish(null), timeout)
        pending = { target, finish(frame) {
          clearTimeout(timer)
          pending = undefined
          done(frame)
        } }
        resolve()
      })
    },
  }
  return stream
}

export async function sse(io, account) {
  const stream = observer(account, io.problem)
  const request = get(io.base + 'realtime/events', { headers: io.headers(account), agent: false }, response => {
    if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/event-stream')) {
      io.problem('SSE HTTP ' + response.statusCode)
      response.destroy()
      stream.end()
      return
    }
    stream.pause = () => response.pause()
    stream.resume = () => response.resume()
    response.setEncoding('utf8')
    let buffer = ''
    response.on('data', chunk => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        try { stream.record(JSON.parse(line.slice(5))) } catch { io.problem('malformed SSE') }
      }
    })
    response.on('error', stream.end)
    response.on('close', stream.end)
  })
  request.on('error', error => {
    io.problem('SSE ' + error.code)
    stream.end()
  })
  stream.close = () => request.destroy()
  if (!await stream.until(0, 15000)) {
    stream.close()
    throw Error('SSE failed to deliver initial frame')
  }
  return stream
}

export async function legacy(io, account) {
  // Resolve the exact SDK packaged with the release under test.
  const { Centrifuge } = createRequire('/app/package.json')('centrifuge')
  const { token } = await io.api('realtime/token', account)
  const stream = observer(account, io.problem)
  const client = new Centrifuge('ws://realtime:8000/connection/websocket', {
    token, websocket: class extends WebSocket {
      constructor(url, protocols) { super(url, { protocols, headers: { origin: io.origin } }) }
    },
  })
  client.on('publication', ({ channel, data }) => {
    if (channel !== 'personal:#' + account.user.id) io.problem('unexpected personal channel')
    else stream.record(data)
  })
  client.on('disconnected', stream.end)
  stream.close = () => client.disconnect()
  client.connect()
  try {
    await client.ready(8000)
    return stream
  } catch (error) {
    stream.close()
    throw error
  }
}
