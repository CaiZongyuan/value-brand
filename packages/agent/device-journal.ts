import type { DatabaseSync } from 'node:sqlite'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { DeviceOutcome } from '../contracts/device.ts'
import { UserError } from '../contracts/server.ts'
import { ModelError } from '../model-gateway/accounts.ts'

type Receipt = { result: DeviceOutcome; localDigest?: string }

// Each intent is durable before the provider/tool starts. A missing receipt after a crash
// is ambiguous even on an unmetered account and must never be automatically retried.
export function deviceJournal(db: DatabaseSync, runId: string, binding: string, material: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_device_steps(
    runId TEXT NOT NULL, step TEXT NOT NULL, result TEXT, PRIMARY KEY(runId,step)
  )`)
  const insert = db.prepare('INSERT OR IGNORE INTO agent_device_steps(runId,step,result) VALUES (?,?,?)')
  insert.run(runId, 'binding', binding)
  insert.run(runId, 'material', material)
  const rows = db.prepare('SELECT step,result FROM agent_device_steps WHERE runId=? ORDER BY rowid').all(runId)
  const steps = new Map(rows.map(row => [String(row.step), row.result]))
  if (steps.get('binding') !== binding || (!steps.has('finish') && steps.get('material') !== material)) {
    throw new UserError('对话、上下文或工具权限已变更，请重新发送。', 409)
  }
  const turns: AssistantMessage[] = []
  const receipts = new Map<string, Receipt>()
  let pending: string | undefined
  for (const [key, value] of steps) {
    if (value === null) pending = key
    else if (key.startsWith('round:')) turns.push(JSON.parse(String(value)))
    else if (key.startsWith('tool:')) receipts.set(key.slice(5), JSON.parse(String(value)))
  }

  function ready() {
    if (pending?.startsWith('round:')) {
      throw new ModelError('settlement_unknown', '上次模型调用结果待核对，请联系管理员。', 409)
    }
    if (pending) throw new UserError('上次工具执行结果待核对，请先核实操作。', 409)
  }
  function begin(key: string) {
    ready()
    if (!insert.run(runId, key, null).changes) throw new UserError('执行步骤已被领取，请同步进度。', 409)
    pending = key
  }
  function commit(value: AssistantMessage | Receipt) {
    if (!pending) throw new Error('缺少执行步骤')
    const update = db.prepare('UPDATE agent_device_steps SET result=? WHERE runId=? AND step=? AND result IS NULL')
    if (!update.run(JSON.stringify(value), runId, pending).changes) throw new UserError('步骤已失效。', 409)
    pending = undefined
  }
  function mark(step: 'finish' | 'observed') {
    ready()
    insert.run(runId, step, '1')
    steps.set(step, '1')
  }
  return { turns, receipts, begin, commit, ready, mark,
    get finished() { return steps.has('finish') },
    get observed() { return steps.has('observed') },
  }
}
