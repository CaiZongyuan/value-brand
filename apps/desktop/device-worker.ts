import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import type { ParentPort } from 'electron'
import type { DeviceHooks, RunnerCommand, RunnerEvent } from '../../packages/contracts/device.ts'
import { runLoop, type LoopJob } from '../../packages/device-runtime/core.ts'

type Command = Exclude<RunnerCommand, { type: 'start' }> | { type: 'start'; job: LoopJob }
type Reply = Extract<RunnerCommand, { type: 'reply' | 'error' }>
type Request = Extract<RunnerEvent, { type: 'step' | 'local' }>

const port: ParentPort = process.parentPort
const controller = new AbortController()
const pending = new Map<number, (reply: Reply) => void>()
let nextId = 0
let started = false

function request(event: Request): Promise<Extract<Reply, { type: 'reply' }>['value']> {
  controller.signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    pending.set(event.id, reply => {
      if (reply.type === 'error') reject(new Error(reply.message))
      else resolve(reply.value)
    })
    port.postMessage(event)
  })
}

const hooks: DeviceHooks = {
  async step(step) {
    const value = await request({ type: 'step', id: ++nextId, step })
    if (!('kind' in value)) throw new Error('任务回执无效')
    return value
  },
  async local(call) {
    const value = await request({ type: 'local', id: ++nextId, call })
    if ('kind' in value) throw new Error('工具回执无效')
    return value
  },
}

async function run(job: LoopJob) {
  // Server receipts survive a new lease. Local Pi state belongs to this attempt only.
  const storage = await openNodeSqliteStorage(':memory:')
  await runLoop(storage, job, hooks, controller.signal)
}

function finish(event: RunnerEvent) {
  port.postMessage(event)
  port.off('message', receive)
}

function receive({ data }: { data: Command }) {
  if (data.type === 'start') {
    if (started) return
    started = true
    void run(data.job).then(
      () => finish({ type: 'complete' }),
      () => finish({ type: 'failed', message: '本机助手执行失败' }),
    )
  } else if (data.type === 'cancel') {
    controller.abort()
    for (const [id, reply] of pending) reply({ type: 'error', id, message: '本机执行已停止' })
    pending.clear()
  } else {
    pending.get(data.id)?.(data)
    pending.delete(data.id)
  }
}

port.on('message', receive)
