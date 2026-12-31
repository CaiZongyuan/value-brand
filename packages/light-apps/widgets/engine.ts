import { widgetLimits, type WidgetEvent, type WidgetOutput, type WidgetState } from './types.ts'

export class WidgetError extends Error {}

const encoder = new TextEncoder()
export const maxDepth = 32

export function checkSize(text: string, limit: number, message: string) {
  if (typeof text !== 'string' || text.length > limit || encoder.encode(text).length > limit) throw new WidgetError(message)
}

export function checkKey(name: string) {
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') throw new WidgetError('不支持这个字段名')
}

// Bound traversal before stringifying. Shared subtrees can expand far beyond the input graph.
export function encodeState(state: WidgetState) {
  let remaining: number = widgetLimits.state
  function visit(value: unknown, depth: number) {
    if (depth > maxDepth) throw new WidgetError('应用数据层级过深')
    remaining -= typeof value === 'string' ? value.length + 2 : 1
    if (remaining < 0) throw new WidgetError('应用数据过大')
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
    if (typeof value !== 'object') throw new WidgetError('应用数据必须是 JSON')
    const array = Array.isArray(value)
    const proto = Object.getPrototypeOf(value)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new WidgetError('应用数据必须是普通对象')
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== value.length + 1) throw new WidgetError('应用数组格式无效')
    for (const [index, key] of keys.entries()) {
      if (array && key === 'length') continue
      if (array && key !== String(index)) throw new WidgetError('应用数组格式无效')
      const property = Object.getOwnPropertyDescriptor(value, key)
      if (typeof key !== 'string' || !property?.enumerable || !('value' in property)) throw new WidgetError('应用字段格式无效')
      checkKey(key)
      if (!array) remaining -= key.length + 3
      visit(property.value, depth + 1)
    }
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new WidgetError('应用数据必须是普通对象')
  visit(state, 0)
  const text = JSON.stringify(state)
  checkSize(text, widgetLimits.state, '应用数据过大')
  return text
}

export function prepareWidget(html: string, state: WidgetState, event: WidgetEvent) {
  checkSize(html, widgetLimits.html, '应用源码过大')
  const { type, name, value } = event
  if (!['init', 'input', 'action', 'plugin'].includes(type) || typeof name !== 'string') throw new WidgetError('应用事件无效')
  if (name.length > widgetLimits.state || (typeof value === 'string' && value.length > widgetLimits.state)) {
    throw new WidgetError('应用事件过大')
  }
  if (type !== 'init' && !name.trim()) {
    throw new WidgetError('应用事件无效')
  }
  checkKey(name)
  const checkbox = type === 'input' && typeof value === 'boolean'
  const optional = (type === 'init' || type === 'action') && value == null
  if (typeof value !== 'string' && !checkbox && !optional) throw new WidgetError('应用事件值无效')
  const eventText = JSON.stringify({ type, name, value })
  checkSize(eventText, widgetLimits.state, '应用事件过大')
  const original = encodeState(state)
  const stateText = type === 'input' ? encodeState({ ...state, [name]: value }) : original
  return { html, stateText, eventText }
}

export type WidgetRequest = ReturnType<typeof prepareWidget>
export type WidgetReply = { output: WidgetOutput } | { error: string }
