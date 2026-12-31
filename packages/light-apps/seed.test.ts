import { expect, test } from 'vitest'
import { checklistInstruction, checklistInstructionFor, extractChecklist } from './seed.ts'

test('recognizes practical preparation questions and explicit lists while respecting opt-outs', () => {
  for (const prompt of ['去京都五天要带什么', '第一次露营需要哪些装备？', '帮我做一份可勾选的待办', '出門要帶什麼？',
    'What should I pack for Kyoto?', 'Shopping list for the weekend', 'Give me a checklist']) {
    expect(checklistInstructionFor(prompt)).toBe(checklistInstruction)
  }
  for (const prompt of ['京都五日游怎么玩？', '不要列清单，简单说去京都带什么', '什么是清单？',
    'What to do in Kyoto?', 'No packing list, just tell me the weather.']) {
    expect(checklistInstructionFor(prompt)).toBeUndefined()
  }
})

test('reads a titled checklist from the answer body, preserving order and only the suggested text', () => {
  const answer = [
    '按五天、四晚准备。', '', '  ## **京都五日行李清单**  ', '', '### 行李箱', ' - [ ]  护照  ',
    '* [x] **衣物**：五套', '', '### 随身携带', '+ [X] 充电线', '出发前看一下天气。',
  ].join('\r\n')
  expect(extractChecklist(answer)).toEqual({ title: '京都五日行李清单', items: ['护照', '衣物：五套', '充电线'] })
})

test('accepts common heading styles, ordered tasks and titleless lists', () => {
  for (const heading of ['### Packing list ###', '**Packing list:**', 'Packing list:', 'Packing list']) {
    expect(extractChecklist(heading + '\n\n1. [ ] Passport\n2) [ ]\tWater bottle')).toEqual({
      title: 'Packing list', items: ['Passport', 'Water bottle'],
    })
  }
  expect(extractChecklist('行前清单：\n- [ ] 核对签证')).toEqual({ title: '行前清单', items: ['核对签证'] })
  expect(extractChecklist('- [ ] Milk\n- [ ] Eggs')).toEqual({ title: 'Checklist', items: ['Milk', 'Eggs'] })
  expect(extractChecklist('- [ ] 牛奶\n- [ ] 鸡蛋')).toEqual({ title: '清单', items: ['牛奶', '鸡蛋'] })
})

test('ignores code, including shorter inner fences and an unfinished example after the list', () => {
  const answer = [
    '````md', '## Example', '- [ ] fake', '```', '- [ ] still fake', '````',
    '    - [ ] indented code', '\t- [ ] more code', '## My errands', '- [ ] Pick up dry cleaning',
    '  ~~~markdown', '- [ ] fake', '  ~~~~', '- [ ] Get groceries', '```', '- [ ] incomplete',
  ].join('\n')
  expect(extractChecklist(answer)).toEqual({ title: 'My errands', items: ['Pick up dry cleaning', 'Get groceries'] })
})

test('ordinary lists, examples, quoted tasks and an isolated checkbox stay ordinary text', () => {
  for (const text of [
    '', '京都五日清单\n- 护照\n- 手机', '1. [ ] Example', 'Type `- [ ] example` to start.', '例如：\n- [ ] 示例',
    '## 例子\n- [ ]  ', '> - [ ] A\n> - [ ] B', '~~~md\n- [ ] A\n- [ ] B\n~~~',
    '## Links\n- [x](https://example.org)\n- [ ](https://example.org)',
  ]) expect(extractChecklist(text)).toBeUndefined()
})

test('keeps the exact size limits and leaves oversized checklists in the original answer in full', () => {
  const title = '题'.repeat(80)
  const items = Array.from({ length: 100 }, (_, i) => String(i).padStart(240, '项'))
  const tasks = items.map(item => '- [ ] ' + item).join('\n')
  const answer = '## ' + title + '\n' + tasks
  expect(extractChecklist(answer)).toEqual({ title, items })
  expect(extractChecklist('## 标' + title + '\n' + tasks)).toBeUndefined()
  expect(extractChecklist(answer + '长')).toBeUndefined()
  expect(extractChecklist(answer + '\n- [ ] 多一项')).toBeUndefined()
})
