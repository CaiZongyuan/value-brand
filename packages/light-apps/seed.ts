import { listLimits } from './limits.ts'

export const checklistInstruction = '用户想要清单，或出行打包、采购、行前准备等建议适合逐项勾选时，用用户的语言在正文给出一份普通 Markdown 任务清单。' +
  '单独一行写“## 简短标题”（最多80字），接着每行写“- [ ] 一项建议”（每项最多240字，最多100项）。' +
  '只写可直接阅读的建议，省略代码围栏、应用代码和状态数据。尊重用户指定的格式，其他问题照常回答。'

const listTerms = /清[单單]|待[办辦]|勾[选選]|\b(?:check[ -]?lists?|to-?dos?|(?:to do|packing|shopping|grocery|task) lists?)\b/i

export function checklistInstructionFor(text: string) {
  if (/(?:不要|不用|无需|别列|什[么麼]是).{0,6}(?:清[单單]|勾[选選])/.test(text) ||
      /\b(?:no|without|skip|what is) (?:a )?(?:check[ -]?list|packing list)\b/i.test(text)) return
  const preparation = /(?:带|帶|准备|準備|买|買|采购|收拾|打包|检查)(?:点|些|好)?(?:什[么麼]|哪些|啥)/
  const supplies = /(?:什[么麼]|哪些|必备|必带)(?:材料|装备|物品|证件|用品|工具|食材)/
  const packing = /\b(?:what|which items|things to)\b.{0,35}\b(?:pack|bring|take along|buy|prepare)\b/i
  if (listTerms.test(text) || preparation.test(text) || supplies.test(text) || packing.test(text)) return checklistInstruction
}

function plainLabel(text: string) {
  return text.replace(/(\*\*|__)(.+?)\1/g, '$2').trim()
}

export function extractChecklist(text: string): { title: string; items: string[] } | undefined {
  const items: string[] = []
  let heading = ''
  let caption = ''
  let fence = ''
  for (const raw of text.split(/\r\n?|\n/)) {
    if (/^(?: {4}| *\t)/.test(raw)) continue
    const line = raw.trim()
    if (!line) continue
    const marker = line.match(/^(`{3,}|~{3,})/)?.[0]
    if (fence) {
      if (marker === line && marker.startsWith(fence)) fence = ''
      continue
    }
    if (marker) {
      fence = marker
      continue
    }

    const task = line.match(/^(?:[-*+]|\d{1,9}[.)])\s+\[[ xX\t]\]\s+(.+)$/)
    if (task) {
      // Both checkbox styles supply labels. Completion belongs to the local copy.
      const item = plainLabel(task[1])
      if (!item || item.length > listLimits.item || items.length === listLimits.count) return
      items.push(item)
    } else if (!items.length && !heading) {
      const header = line.match(/^#{1,6}\s+(.+)$/)
      if (header) heading = header[1].replace(/\s#+$/, '')
      else if (/^(?:\*\*|__)|[：:]$|清[单單]$|\b(?:check)?list$/i.test(line)) caption = line
    }
  }
  if (!items.length) return
  let title = plainLabel(heading || caption).replace(/[：:]$/, '').trim()
  if (title.length > listLimits.title || (items.length === 1 && !heading && !listTerms.test(title))) return
  if (!title) title = items.some(item => /\p{Script=Han}/u.test(item)) ? '清单' : 'Checklist'
  return { title, items }
}
