import * as z from 'zod/mini'
import { t } from '../../ui/i18n'
import { checkSize } from './engine'
import { widgetLimits } from './types'

const edit = z.strictObject({ old: z.string().check(z.minLength(1)), new: z.string() })
const patch = z.strictObject({
  edits: z.pipe(
    z.custom<unknown[]>(value => Array.isArray(value) && value.length > 0 && value.length <= 100),
    z.array(edit),
  ),
})

export function applyWidgetEdits(html: string, reply: string) {
  if (!html.trim()) throw new Error(t('新应用需要完整的 HTML。', 'A new app needs complete HTML.'))
  checkSize(reply, widgetLimits.html, t('修改内容过长，请缩短补丁。', 'The patch is too long. Send a shorter patch.'))
  let value: unknown
  try {
    value = JSON.parse(reply)
  } catch {
    throw new Error(t('修改内容不是完整的 JSON。', 'The edit response is incomplete or invalid JSON.'))
  }
  const result = patch.safeParse(value)
  if (!result.success) {
    throw new Error(t('补丁需要 1–100 组 old 和 new 文本，old 不能为空。',
      'Use 1–100 edits with old and new strings. Each old must be nonempty.'))
  }

  // Match against the preceding edit, but expose only the complete result.
  let draft = html
  for (const [index, { old, new: replacement }] of result.data.edits.entries()) {
    const start = draft.indexOf(old)
    if (start < 0) {
      throw new Error(t('第 ' + (index + 1) + ' 处修改未匹配，请核对原文和空格。',
        'Edit ' + (index + 1) + ' did not match. Copy the exact text including whitespace.'))
    }
    if (draft.indexOf(old, start + 1) >= 0) {
      throw new Error(t('第 ' + (index + 1) + ' 处修改匹配多次，请补充上下文。',
        'Edit ' + (index + 1) + ' matched more than once. Include more context.'))
    }
    draft = draft.slice(0, start) + replacement + draft.slice(start + old.length)
  }
  return { html: draft, edits: result.data.edits.length }
}
