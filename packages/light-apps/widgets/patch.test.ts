import { expect, test } from 'vitest'
import { applyWidgetEdits } from './patch.ts'

test('edits are sequential literal replacements, including whitespace, deletion and dollar signs', () => {
  const html = '  <title>A</title>\r\n<p>.*</p>\n'
  const edits = [
    { old: '<p>.*</p>', new: '<p>$& $1</p>' },
    { old: '$1', new: '$2' },
    { old: '\r\n', new: '' },
  ]
  expect(applyWidgetEdits(html, JSON.stringify({ edits }))).toEqual({ html: '  <title>A</title><p>$& $2</p>\n', edits: 3 })
})

test('checks uniqueness including overlapping matches and rejects a missing target after a successful edit', () => {
  const edit = { old: 'aa', new: 'b' }
  expect(() => applyWidgetEdits('aaa', JSON.stringify({ edits: [edit] }))).toThrow(/匹配多次/)
  expect(() => applyWidgetEdits('aa', JSON.stringify({ edits: [edit, edit] }))).toThrow(/第 2 处修改未匹配/)
})

test('requires a bounded list of exact text edits on existing source', () => {
  const edit = { old: 'a', new: 'aa' }
  for (const value of [
    [], { edits: [] }, { edits: [null] }, { edits: [{ old: '', new: 'x' }] }, { edits: [{ old: 'a', new: 5 }] },
    { edits: [edit], html: 'other' }, { edits: [{ ...edit, code: 'throw 1' }] },
    { edits: Array(101).fill({ old: 'a', new: 'a' }) },
  ]) expect(() => applyWidgetEdits('a', JSON.stringify(value))).toThrow()
  expect(() => applyWidgetEdits('', JSON.stringify({ edits: [edit] }))).toThrow(/完整的 HTML/)
  expect(() => applyWidgetEdits('a', '({edits:[{old:"a",new:"b"}]})')).toThrow(/JSON/)
})
