import { IndexedDbStorage } from '@earendil-works/pi-durable/storage/indexeddb'
import type { DeviceHooks, RunnerCommand, RunnerEvent } from '../contracts/device.ts'
import { runLoop, type LoopJob } from './core.ts'

// Only the parent holds credentials. Each worker handles one claim, one RPC at a time.
type Reply = Extract<RunnerCommand, { type: 'reply' }>
type Start = { type: 'start'; job: LoopJob; database: string }
export type WorkerCommand = Start | Reply
const controller = new AbortController()
let sequence = 0

function request(event: Extract<RunnerEvent, { type: 'step' | 'local' }>) {
  return new Promise<Reply['value']>(resolve => {
    self.onmessage = ({ data }: MessageEvent<WorkerCommand>) => {
      if (data.type !== 'reply' || data.id !== event.id) return
      self.onmessage = null
      resolve(data.value)
    }
    self.postMessage(event)
  })
}

const hooks: DeviceHooks = {
  async step(step) {
    const value = await request({ type: 'step', id: ++sequence, step })
    if (!('kind' in value)) throw new Error('任务回执无效')
    return value
  },
  async local(call) {
    const value = await request({ type: 'local', id: ++sequence, call })
    if ('kind' in value) throw new Error('设备审批回执无效')
    return value
  },
}

self.onmessageerror = () => controller.abort(new Error('设备执行器无法读取回执'))
self.onmessage = async ({ data }: MessageEvent<WorkerCommand>) => {
  if (data.type !== 'start') return
  self.onmessage = null
  const { job, database } = data
  try {
    // A crash may have left Pi tasks behind. Never resume them under a new lease.
    await IndexedDbStorage.delete(database)
    controller.signal.throwIfAborted()
    const storage = await IndexedDbStorage.open(database)
    await runLoop(storage, job, hooks, controller.signal)
    self.postMessage({ type: 'complete' } satisfies RunnerEvent)
  } catch (error) {
    const message = error instanceof Error ? error.message : '设备执行失败'
    self.postMessage({ type: 'failed', message } satisfies RunnerEvent)
  }
}
