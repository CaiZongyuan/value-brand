import { expect, test, vi } from 'vitest'
import { projectLimits } from './contract.ts'
import { createProjectData } from './data.ts'

function preview() {
  const call = createProjectData('personal', 'draft', true)
  return (op: string, ...args: unknown[]) => call({ op, args })
}

test('每次预览使用独立内存，读写不共享对象引用，失败写入不污染后续调用', async () => {
  const a = preview()
  const b = preview()
  const input = { log: ['开始'] }
  await a('state.set', input)
  await a('db.put', 'table', 'key', input)
  input.log.length = 0
  const result = await a('db.get', 'table', 'key') as typeof input
  result.log.pop()
  await a('files.write', '日记/一.txt', '晴天')
  await expect(a('files.write', '日记/一.txt', '字'.repeat(projectLimits.dataBytes / 2))).rejects.toThrow()
  expect(await a('state.get')).toEqual({ log: ['开始'] })
  expect(await a('db.get', 'table', 'key')).toEqual({ log: ['开始'] })
  expect(await a('files.read', '日记/一.txt')).toBe('晴天')
  expect(await b('state.get')).toEqual({})
  expect(await b('db.get', 'table', 'key')).toBeNull()
  expect(await b('files.read', '日记/一.txt')).toBeNull()
  await a('db.delete', 'table', 'key')
  await a('db.delete', 'table', 'key')
  expect(await a('db.list', 'table')).toEqual([])
})

test('校验操作和参数，拦截危险键、路径越界与非 JSON 数据，不触发访问器', async () => {
  const call = preview()
  const get = vi.fn()
  const cyclic: Record<string, unknown> = {}
  cyclic.loop = cyclic
  for (const invalid of [undefined, Infinity, NaN, 1n, new Date(), new Map(), Symbol(), () => {}, Array(10), cyclic,
    [{ constructor: 1 }], { ['__proto__']: 'value' }, { nested: { prototype: true } }, Object.defineProperty({}, 'x', { get }),
  ]) {
    await expect(call('state.set', { invalid })).rejects.toThrow()
    await expect(call('db.put', 'table', 'k', invalid)).rejects.toThrow()
  }
  expect(get).not.toHaveBeenCalled()
  for (const key of [' ', 'constructor', '__proto__', 'prototype', 'toString']) {
    await expect(call('db.put', key, 'a', 1)).rejects.toThrow()
    await expect(call('db.get', 'a', key)).rejects.toThrow()
    await expect(call('db.delete', key, 'x')).rejects.toThrow()
    await expect(call('files.write', key, 'text')).rejects.toThrow()
  }
  for (const [op, ...args] of [
    ['unknown'], ['db.put', 't', 'k'], ['db.list', 't', 1], ['db.get', 'a', 1], ['state.get', 'x'], ['state.set', null],
    ['state.set', []], ['files.write', 'x', 12], ['files.read', '../x'], ['files.remove', 'a/./b'], ['files.list', '/'],
  ] as const) await expect(call(op, ...args)).rejects.toThrow()
  expect(await call('state.get')).toEqual({})
  expect(await call('db.list', 'table')).toEqual([])
  expect(await call('files.list')).toEqual([])
})
