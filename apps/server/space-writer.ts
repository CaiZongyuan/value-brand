import { spawn } from 'node:child_process'
import { Socket } from 'node:net'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { UserError } from '../../packages/contracts/server.ts'
import type { SpaceWriteReply, SpaceWriteRequest } from '../../packages/contracts/spaces.ts'
import type { SpaceWriter } from '../../packages/light-apps/spaces.ts'

const unavailable = () => new UserError('协作服务暂时不可用，请稍后重试', 503)

// One pipe per instance. A lost reply has an unknown commit outcome, so only the caller may retry.
function connect(binary: string, database: string) {
  const child = spawn(binary, ['--space-writer', database], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pending = new Map<number, (reply?: SpaceWriteReply) => void>()
  let stopped = false
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))

  function stop() {
    if (stopped) return
    stopped = true
    for (const finish of pending.values()) finish()
    lines.close()
    child.kill()
  }

  function receive(line: string) {
    try {
      const reply: SpaceWriteReply = JSON.parse(line)
      const finish = pending.get(reply.id)
      if (!finish || (reply.status === 200
        ? typeof reply.spaceId !== 'string' || !reply.spaceId
        : ![400, 401, 403, 404, 409, 413, 500, 503].includes(reply.status) || typeof reply.error !== 'string')) return stop()
      finish(reply)
    } catch {
      stop()
    }
  }

  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(stop, 15_000)
    function failed() {
      clearTimeout(timer)
      reject(unavailable())
    }
    lines.once('close', failed)
    lines.once('line', line => {
      if (line !== '{"ready":1}') return stop()
      clearTimeout(timer)
      lines.off('close', failed)
      lines.on('line', receive)
      resolve()
    })
  })
  child.on('error', stop)
  child.stdin.on('error', stop)
  lines.on('error', stop)
  lines.on('close', stop)
  // Hono CLI loads a disposable app without a server handle. Idle pipes must let it exit.
  child.unref()
  if (child.stdin instanceof Socket) child.stdin.unref()
  if (child.stdout instanceof Socket) child.stdout.unref()

  return {
    started, exited,
    get stopped() { return stopped },
    send(request: SpaceWriteRequest) {
      if (stopped || !child.stdin.writable) throw unavailable()
      const line = JSON.stringify(request) + '\n'
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(stop, 15_000)
        pending.set(request.id, reply => {
          clearTimeout(timer)
          pending.delete(request.id)
          if (!reply) reject(unavailable())
          else if (reply.status === 200) resolve(reply.spaceId)
          else reject(new UserError(reply.error, reply.status))
        })
        child.stdin.write(line)
      })
    },
    async close() {
      if (!stopped) child.stdin.end()
      const timer = setTimeout(stop, 6000)
      try { await exited } finally { clearTimeout(timer) }
    },
  }
}

export function spaceWriter(dir: string, instanceId: string) {
  const mode = process.env.VALUE_BRAND_SPACE_WRITER ?? 'hono'
  if (mode === 'hono') return
  if (mode !== 'rust') throw new Error('VALUE_BRAND_SPACE_WRITER must be hono or rust')
  const executable = process.platform === 'win32' ? 'value-brand-control.exe' : 'value-brand-control'
  const profile = process.env.NODE_ENV === 'development' ? 'debug' : 'release'
  const binary = process.env.VALUE_BRAND_SPACE_BINARY ? resolve(process.env.VALUE_BRAND_SPACE_BINARY) : resolve('target', profile, executable)
  const database = resolve(dir, 'app.sqlite')
  let worker: ReturnType<typeof connect> | undefined
  let closed = false
  let serial = 0
  let inFlight = 0

  async function start() {
    if (worker?.stopped) {
      const previous = worker
      await previous.exited
      if (worker === previous) worker = undefined
    }
    if (closed) throw unavailable()
    const active = worker ??= connect(binary, database)
    await active.started
    if (closed || active.stopped) throw unavailable()
    return active
  }

  const write: SpaceWriter = async (userId, sessionId, command) => {
    if (inFlight >= 32) throw unavailable()
    inFlight++
    try {
      const active = await start()
      return await active.send({ id: ++serial, instanceId, userId, sessionId, command })
    } finally {
      inFlight--
    }
  }

  async function close() {
    closed = true
    await worker?.close()
  }

  return { write, start: async () => { await start() }, close }
}
