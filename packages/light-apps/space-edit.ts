import type { SpaceItem, SpaceItemChange } from '../contracts/spaces.ts'
import { listLimits } from './limits.ts'
import type { Detail } from './space-shared.tsx'
import type { WidgetState } from './widgets/types.ts'

export type ItemEdit = { change: SpaceItemChange; before?: SpaceItem; item: SpaceItem }
export type Pending = { version: number; state: WidgetState; edit?: ItemEdit; reviewOnly?: boolean }
export type Comparison = {
  result: 'merge' | 'applied' | 'conflict'
  latest?: SpaceItem
  retry?: SpaceItemChange
  full?: boolean
}

export function editList(base: Detail, change: SpaceItemChange): Pending {
  const items = base.state.items as SpaceItem[]
  if (change.op === 'add') {
    return { version: base.version, state: { items: [...items, change.item] }, edit: { change, item: change.item } }
  }
  const before = items.find(entry => entry.id === change.itemId)!
  const item = change.op === 'check' ? { ...before, checked: change.checked }
    : change.op === 'rename' ? { ...before, text: change.text } : before
  const next = change.op === 'remove' ? items.filter(entry => entry !== before)
    : items.map(entry => entry === before ? item : entry)
  return { version: base.version, state: { items: next }, edit: { change, before, item } }
}

export function compareEdit({ change, before, item }: ItemEdit, items: SpaceItem[]): Comparison {
  const latest = items.find(entry => entry.id === item.id)
  const full = items.length >= listLimits.count
  if (change.op === 'add') {
    if (!latest) return { result: 'merge', retry: change, full }
    const same = latest.text === item.text && latest.checked === item.checked
    return { result: same ? 'applied' : 'conflict', latest }
  }
  if (change.op === 'remove') {
    if (!latest) return { result: 'applied' }
    const same = latest.text === item.text && latest.checked === item.checked
    return { result: same ? 'merge' : 'conflict', latest, retry: change }
  }
  if (!latest) return { result: 'conflict', retry: { op: 'add', item }, full }
  const field = change.op === 'rename' ? 'text' : 'checked'
  if (latest[field] === item[field]) return { result: 'applied', latest }
  return { result: latest[field] === before?.[field] ? 'merge' : 'conflict', latest, retry: change }
}
