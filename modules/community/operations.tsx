import { useState } from 'react'
import type { ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { Plus } from '../../packages/ui/icons'
import type { AssistantOverview, AssistantTemplate } from './model.ts'
import { Choice, Loading, LongText, SaveForm, TextField, usePage } from './controls.tsx'

function scopeLabel(scope: AssistantTemplate['scope']) {
  return { default: t('社群默认', 'Community defaults'), group: t('分组模板', 'Group template'), user: t('个人配置', 'Individual settings') }[scope]
}

function fields() {
  return [
    ['assistant', t('助手名称', 'Assistant name'), 60],
    ['tone', t('沟通风格', 'Communication style'), 200],
    ['instructions', t('自定义指令', 'Custom instructions'), 3000],
  ] as const
}

function sourceLabel(source: string) {
  if (source.startsWith('分组 · ')) return t(source, source.replace('分组 · ', 'Group · '))
  const sources: Record<string, string> = {
    '平台默认': 'Platform defaults', '个人配置': 'Individual settings', '社群默认': 'Community defaults', '个人偏好': 'Personal preference',
  }
  return t(source, sources[source] ?? source)
}

function groupNames(value: string) {
  return value.split('\n').map(name => name.trim()).filter(Boolean)
}

function validateGroups(value: string) {
  const groups = groupNames(value)
  if (groups.length > 20) return t('最多填写 20 个分组。', 'Enter up to 20 groups.')
  if (groups.some(name => name.length > 40)) return t('分组名称最多 40 个字符。', 'Use up to 40 characters per group name.')
  if (new Set(groups).size !== groups.length) return t('分组名称不能重复。', 'Remove duplicate group names.')
  return ''
}

function EditAssistant({ view, item, close }: {
  view: ViewProps; item?: AssistantOverview; close: () => void
}) {
  const template = item?.template
  const title = template ? scopeLabel(template.scope) + (template.scope === 'default' ? '' : ' · ' + item.label) : t('新增分组模板', 'New group template')
  return <SaveForm title={title} view={view} path="/admin/assistants" done={close}
    description={t('字段留空时继承下一层设置。用户自己的偏好始终优先。', 'Blank fields inherit the next setting. Personal preferences take priority.')}
    label={t('保存助手配置', 'Save assistant settings')} success={t('助手配置已更新', 'Assistant settings updated')}
    value={form => ({
      ...Object.fromEntries(form), scope: template?.scope ?? 'group', target: template?.target ?? form.get('target'),
      version: template?.version ?? 0, groups: groupNames(String(form.get('groups') ?? '')),
    })}>
    {!template && <TextField label={t('分组名称', 'Group name')} name="target" max={40} />}
    {fields().map(([key, label, max]) => <TextField key={key} label={label} name={key} max={max}
      multiline={key === 'instructions'} rows={3} initial={template?.[key]} optional placeholder={t('留空继承', 'Leave blank to inherit')} />)}
    {item && template?.scope === 'user' && <div>
      <TextField label={t('优先分组', 'Group priority')} name="groups" initial={template.groups.join('\n')} max={820} multiline rows={3} optional
        validate={validateGroups} placeholder={t('每行一个分组，最多 20 组', 'One group per line, up to 20 groups')} />
      <p className="cm-meta">{t('从上到下依次继承。权益分组「' + item.primaryGroup + '」若未列出则排在最后。此顺序仅用于助手配置。',
        'Only assistant settings use this order, from top to bottom. The benefit group “' + item.primaryGroup + '” comes last if omitted.')}</p>
    </div>}
  </SaveForm>
}

function TemplateSection({ view, scope, items }: {
  view: ViewProps; scope: AssistantTemplate['scope']; items: AssistantOverview[]
}) {
  const [target, setTarget] = useState(items[0]?.template.target)
  const [editing, setEditing] = useState<AssistantOverview | 'new'>()
  const current = items.find(item => item.template.target === target) ?? items[0]
  const title = scopeLabel(scope)
  return <section className="cm-stack cm-template">
    <div className="cm-between">
      <h2>{title}</h2>
      <div className="cm-row">
        {scope === 'group' && <Button variant="plain" className="cm-link" onClick={() => setEditing('new')}>
          <Plus size={16} aria-hidden="true" />{t('新增分组模板', 'Add group template')}</Button>}
        {current && <Button aria-label={t('编辑', 'Edit ') + title} onClick={() => setEditing(current)}>{t('编辑', 'Edit')}</Button>}
      </div>
    </div>
    {current && <>
      {scope !== 'default' && <Choice label={scope === 'group' ? t('选择分组', 'Select group') : t('选择用户', 'Select user')} name={scope}
        options={items.map(item => [item.template.target, item.label])} value={current.template.target} change={setTarget} />}
      {current.primaryGroup && <p className="cm-meta">{t('分组顺序 · ', 'Group order · ')}{[...new Set([...current.template.groups, current.primaryGroup])].join(' → ')}</p>}
      <dl className="cm-sources" key={current.template.target}>
        {fields().map(([key, label]) => {
          const value = current.effective[key]
          return <div key={key}>
            <dt>{label}</dt>
            <dd>{value === undefined ? t('仅本人可见', 'Private to user') : value ?
              <LongText text={value} label={title + ' · ' + label} /> : t('未设置', 'Not set')}</dd>
            <dd className="cm-accent">{sourceLabel(current.sources[key])}</dd>
          </div>
        })}
      </dl>
    </>}
    {editing && <EditAssistant view={view} item={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} />}
  </section>
}

export function Assistants({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<AssistantOverview[]>(view, '/api/community/admin/assistants')
  if (!data) return <Loading error={error} retry={retry} />
  return <div className="cm-stack">
    {error && <Loading error={error} retry={retry} />}
    {(['default', 'group', 'user'] as const).map(scope => <TemplateSection key={scope} view={view} scope={scope}
      items={data.filter(item => item.template.scope === scope)} />)}
  </div>
}
