import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { localToolNames, type DeviceJob, type DeviceStep, type DeviceStepResult } from '../contracts/device.ts'
import type { DeviceSession } from '../contracts/device-server.ts'
import { UserError, type Run, type Services } from '../contracts/server.ts'
import { registeredDevice, type DeviceGrant } from './registry.ts'

const claimWindow = 25_000
const leaseWindow = 20_000
const runLimit = 180_000

type Release = 'background' | 'disabled' | 'failed'
type State = 'waiting' | 'handoff' | 'finished' | 'disabled' | 'failed'
type Delivery = {
  runId: string
  claim: () => DeviceJob | null
  offline: () => void
  renew: (lease: string) => void
  step: (lease: string, step: DeviceStep) => Promise<DeviceStepResult>
  release: (lease: string, reason: Release) => void
  cancel: () => void
}

function receipt(lease: string, action: string) {
  return createHash('sha256').update(JSON.stringify([lease, action])).digest('hex')
}

function expired() {
  return new UserError('任务已结束或设备租约已失效，请重新领取', 409)
}

function deviceFailure(reason: 'disabled' | 'failed') {
  return new UserError(reason === 'disabled' ? '目标设备已停用，请重新选择设备' : '设备执行失败，请重试或选择服务端', 409)
}

// Bind the initiating login inside the enqueue transaction. A retry can come from a different device.
export function bindDeviceRun(db: DatabaseSync, runId: string, { deviceId, origin }: DeviceGrant) {
  db.prepare("INSERT INTO device_dispatch (runId,deviceId,state,origin) VALUES (?,?,'waiting',?)")
    .run(runId, deviceId, origin)
}

export function createDispatch(services: Services) {
  const { db } = services
  // A single server owns the chat queue. Leases die with the process, while server takeover and
  // acknowledged terminal decisions must survive a restart before chat publishes the final reply.
  db.exec(`CREATE TABLE IF NOT EXISTS device_dispatch (
    runId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, origin TEXT
  )`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('device_dispatch') WHERE name='origin'").get()) {
    db.exec('ALTER TABLE device_dispatch ADD COLUMN origin TEXT')
  }
  // Invalidate even queued runs in the same write. Re-enabling cannot restore a withdrawn grant.
  db.exec(`CREATE INDEX IF NOT EXISTS device_pending ON device_dispatch(deviceId) WHERE state IN ('waiting','handoff');
    CREATE TRIGGER IF NOT EXISTS device_restrict AFTER UPDATE OF localOnly,presence ON device_registrations
    WHEN (OLD.localOnly=0 AND NEW.localOnly=1) OR NEW.presence='disabled' BEGIN
      UPDATE device_dispatch SET origin=NULL WHERE deviceId=NEW.id AND state IN ('waiting','handoff')
        AND (origin='remote' OR NEW.presence='disabled');
    END;`)
  const active = new Map<string, Delivery>()
  let closed = false

  function target(run: Run) {
    if (closed || run.scope !== 'private' || !run.execution || run.id.startsWith('plan:') ||
        run.agent.id !== 'agent:' + run.requester.id || run.source.sender.kind !== 'human' ||
        run.source.sender.id !== run.requester.id || !services.chat.valid(run)) {
      throw new UserError('任务已停止或对话权限已变更', 403)
    }
    const device = registeredDevice(db, run.requester.id, run.execution.deviceId)
    const row = db.prepare('SELECT state,origin FROM device_dispatch WHERE runId=? AND deviceId=?').get(run.id, device.id)
    const state = row?.state as State | undefined
    const allowed = row?.origin === 'local' || (row?.origin === 'remote' && !device.localOnly)
    if (state !== 'finished' && !allowed) {
      throw new UserError('设备授权已变更，请在获准设备上重新生成', 403)
    }
    return { device, state }
  }

  function capabilities(run: Run) {
    return run.execution ? target(run).device.tools : []
  }

  async function dispatch(run: Run, session: DeviceSession, signal: AbortSignal) {
    signal.throwIfAborted()
    const { device, state: previous } = target(run)
    const deviceId = device.id
    const { allowHandoff } = run.execution!
    const runId = run.id
    if (active.has(deviceId)) throw new UserError('目标设备正在执行其他任务', 409)
    if (previous === 'finished') return session.answer()
    if (previous === 'disabled' || previous === 'failed') throw deviceFailure(previous)
    const tools = session.tools.map(({ name, description, parameters, local }) => ({
      name, description, parameters, ...(local && { local }),
    }))
    const required = localToolNames.filter(name => tools.some(tool => tool.name === name))
    const deadline = Date.now() + runLimit
    let waitUntil = Date.now() + claimWindow
    let lease: { token: string; expires: number } | undefined
    let pending: { key: string; work: Promise<DeviceStepResult> } | undefined
    let handoff = previous === 'handoff'
    let transferring = false
    let settle: (result: { answer: string } | { error: unknown }) => void

    function record(state: State, ack: string | null = null) {
      db.prepare('UPDATE device_dispatch SET state=?,receipt=? WHERE runId=? AND deviceId=?')
        .run(state, ack, runId, deviceId)
    }

    function cancel() {
      settle({ error: signal.reason ?? new DOMException('已停止回复', 'AbortError') })
    }

    // Fence the old writer before waiting for the current model/tool operation to reach its journal.
    async function transfer() {
      if (!handoff || pending || transferring || active.get(deviceId) !== delivery) return
      transferring = true
      try {
        if (!allowHandoff) throw expired()
        if (!check()) return
        const answer = await session.handoff()
        if (check()) settle({ answer })
      } catch (error) {
        settle({ error })
      }
    }

    function offline(ack?: string) {
      if (handoff) return
      if (allowHandoff) {
        record('handoff', ack)
        handoff = true
      } else {
        if (ack) record('waiting', ack)
        if (lease) waitUntil = Date.now() + claimWindow
      }
      lease = undefined
      void transfer()
    }

    // Check on requests as well as on the timer so a delayed timer cannot revive an expired lease.
    function check() {
      if (active.get(deviceId) !== delivery) return false
      try {
        const { device: current } = target(run)
        const now = Date.now()
        if (now >= deadline) throw new UserError('设备任务执行超时，请重试', 504)
        if (!handoff) {
          if (required.some(name => !current.tools.includes(name))) throw new UserError('设备权限已变更，请重新发送', 403)
          if (lease && (now >= lease.expires || !current.online)) offline()
          if (!lease && !handoff && now >= waitUntil) {
            if (!allowHandoff) throw new UserError('等待设备超时，请打开目标设备后重试或选择服务端', 504)
            offline()
          }
        }
        return true
      } catch (error) {
        settle({ error })
        return false
      }
    }

    function claim(): DeviceJob | null {
      if (!check() || handoff || (!lease && pending)) return null
      lease ??= { token: randomUUID(), expires: Date.now() + leaseWindow }
      return { runId, deviceId, lease: lease.token, roomId: run.conversationId, prompt: run.source.text, tools, allowHandoff }
    }

    function verify(token: string) {
      if (!check() || lease?.token !== token) throw expired()
      return lease
    }

    function renew(token: string) {
      verify(token).expires = Date.now() + leaseWindow
    }

    function release(token: string, reason: Release) {
      verify(token)
      const ack = receipt(token, reason)
      if (reason === 'background') return offline(ack)
      record(reason, ack)
      settle({ error: deviceFailure(reason) })
    }

    async function perform(token: string, step: DeviceStep) {
      try {
        const result = await session.step(step)
        verify(token)
        if (step.kind === 'finish') {
          if (result.kind !== 'done') throw new UserError('设备任务尚未完成', 409)
          const answer = session.answer()
          record('finished', receipt(token, 'finish'))
          settle({ answer })
        }
        return result
      } catch (error) {
        verify(token)
        if (error instanceof UserError && (error.status === 400 || error.status === 409)) throw error
        settle({ error })
        if (error instanceof UserError) throw error
        throw new UserError('设备步骤执行失败，请重试', 502)
      }
    }

    function step(token: string, input: DeviceStep) {
      renew(token)
      const key = JSON.stringify(input)
      if (pending && pending.key !== key) throw new UserError('上一项设备操作仍在执行', 409)
      if (pending) return pending.work
      const work = perform(token, input).finally(() => {
        pending = undefined
        void transfer()
      })
      pending = { key, work }
      return work
    }

    const delivery = { runId, claim, offline, renew, step, release, cancel }
    return new Promise<string>((resolve, reject) => {
      const timer = setInterval(check, 1000).unref()
      settle = result => {
        if (active.get(deviceId) !== delivery) return
        active.delete(deviceId)
        signal.removeEventListener('abort', cancel)
        clearInterval(timer)
        if ('answer' in result) resolve(result.answer)
        else reject(result.error)
      }
      active.set(deviceId, delivery)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (handoff) void transfer()
        else if (!device.online && allowHandoff) offline()
        else services.notify(run.requester.id, 'device', deviceId)
      } catch (error) {
        settle({ error })
      }
    })
  }

  function current(deviceId: string, runId: string) {
    const delivery = active.get(deviceId)
    if (!delivery || delivery.runId !== runId) throw expired()
    return delivery
  }

  function acknowledged(deviceId: string, runId: string, lease: string, action: string) {
    return !!db.prepare('SELECT 1 FROM device_dispatch WHERE runId=? AND deviceId=? AND receipt=?')
      .get(runId, deviceId, receipt(lease, action))
  }

  function close() {
    closed = true
    for (const delivery of active.values()) delivery.cancel()
  }

  return { dispatch, capabilities, close, current, acknowledged,
    claim: (deviceId: string) => active.get(deviceId)?.claim() ?? null,
    offline: (deviceId: string) => active.get(deviceId)?.offline(),
  }
}
