import { useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Plus, RefreshCw } from 'lucide-react'
import type { ViewProps } from '../../packages/contracts/index.ts'
import type { AssistantOverview, AssistantTemplate, ModelUsage } from './model.ts'
import { Choice, Loading, Modal, SaveForm, TextField, usePage } from './controls.tsx'

const titles = { default: '社群默认', group: '分组模板', user: '个人配置' }
const fields = [
  ['assistant', '助手名称', 60], ['tone', '沟通风格', 200], ['instructions', '自定义指令', 3000],
] as const

function EditAssistant({ view, item, close }: {
  view: ViewProps; item?: AssistantOverview; close: () => void
}) {
  const template = item?.template
  const title = item && item.template.scope !== 'default' ? titles[item.template.scope] + ' · ' + item.label : item?.label
  return <Modal close={close} title={title ?? '新增分组模板'}
    description="字段留空时继承下一层设置。用户自己的偏好始终优先。">
    <SaveForm view={view} path="/admin/assistants" done={close} label="保存助手配置" success="助手配置已更新"
      value={form => ({
        ...Object.fromEntries(form), scope: template?.scope ?? 'group', target: template?.target ?? form.get('target'),
        version: template?.version ?? 0,
        groups: String(form.get('groups') ?? '').split('\n').map(name => name.trim()).filter(Boolean),
      })}>
      {!template && <TextField label="分组名称" name="target" max={40} />}
      {fields.map(([key, label, max]) => <TextField key={key} label={label} name={key} max={max}
        multiline={key === 'instructions'} rows={3} initial={template?.[key]} optional placeholder="留空继承" />)}
      {template?.scope === 'user' && <div>
        <TextField label="优先分组" name="groups" initial={template.groups.join('\n')} max={820} multiline rows={2} optional
          placeholder="每行一个分组，最多 20 组" />
        <p className="cm-meta">从上到下依次继承。权益分组「{item?.primaryGroup}」若未列出则排在最后。此顺序仅用于助手配置。</p>
      </div>}
    </SaveForm>
  </Modal>
}

function TemplateSection({ view, scope, items }: {
  view: ViewProps; scope: AssistantTemplate['scope']; items: AssistantOverview[]
}) {
  const [target, setTarget] = useState(items[0]?.template.target)
  const [editing, setEditing] = useState<AssistantOverview | 'new'>()
  const current = items.find(item => item.template.target === target) ?? items[0]
  const title = titles[scope]
  return <section className="cm-stack cm-template">
    <div className="cm-between">
      <h2>{title}</h2>
      <div className="cm-row">
        {scope === 'group' && <Button className="cm-link" onClick={() => setEditing('new')}>
          <Plus size={16} aria-hidden="true" />新增分组模板</Button>}
        {current && <Button className="cm-btn" aria-label={'编辑' + title} onClick={() => setEditing(current)}>编辑</Button>}
      </div>
    </div>
    {current && <>
      {scope !== 'default' && <Choice label={scope === 'group' ? '选择分组' : '选择用户'} name={scope}
        options={items.map(item => [item.template.target, item.label])} value={current.template.target} change={setTarget} />}
      {current.primaryGroup && <p className="cm-meta">分组顺序 · {[...new Set([...current.template.groups, current.primaryGroup])].join(' → ')}</p>}
      <dl className="cm-sources">
        {fields.map(([key, label]) => <div key={key}>
          <dt>{label}</dt><dd>{current.effective[key] === undefined ? '仅本人可见' : current.effective[key] || '未设置'}</dd>
          <dd className="cm-accent">{current.sources[key]}</dd>
        </div>)}
      </dl>
    </>}
    {editing && <EditAssistant view={view} item={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} />}
  </section>
}

export function Assistants({ view }: { view: ViewProps }) {
  const { data, error } = usePage<AssistantOverview[]>(view, '/api/community/admin/assistants')
  if (error || !data) return <Loading error={error} retry={view.refresh} />
  return <div className="cm-stack">
    {(['default', 'group', 'user'] as const).map(scope => <TemplateSection key={scope} view={view} scope={scope}
      items={data.filter(item => item.template.scope === scope)} />)}
  </div>
}

export function Usage({ view }: { view: ViewProps }) {
  const { data, error } = usePage<ModelUsage[]>(view, '/api/community/admin/usage')
  if (error || !data) return <Loading error={error} retry={view.refresh} />
  const total = (field: 'succeeded' | 'failed' | 'stopped') => data.reduce((sum, row) => sum + row[field], 0)
  return <>
    <div className="cm-between">
      <h2>最近 30 天</h2>
      <Button className="cm-btn" onClick={view.refresh}><RefreshCw size={15} aria-hidden="true" />刷新用量</Button>
    </div>
    {!data.length ? <p className="cm-meta">此期间暂无已结束的助手运行。</p> : <>
      <dl className="cm-summary">
        <div><dt>成功</dt><dd>{total('succeeded')}</dd></div>
        <div><dt>失败</dt><dd>{total('failed')}</dd></div>
        <div><dt>已停止</dt><dd>{total('stopped')}</dd></div>
      </dl>
      {data.map(row => <article className="cm-line" key={row.model}>
        <div className="cm-between">
          <h3>{row.model || '未载入模型'}</h3>
          <span className="cm-meta">成功 {row.succeeded} · 失败 {row.failed} · 已停止 {row.stopped}</span>
        </div>
        <dl className="cm-usage">
          <div><dt>输入令牌</dt><dd>{row.inputTokens?.toLocaleString('zh-CN')}</dd></div>
          <div><dt>输出令牌</dt><dd>{row.outputTokens?.toLocaleString('zh-CN')}</dd></div>
          <div><dt>令牌总量</dt><dd>{row.totalTokens?.toLocaleString('zh-CN')}</dd></div>
          <div><dt>费用（美元）</dt><dd>{row.cost}</dd></div>
        </dl>
        {row.metered < row.succeeded + row.failed + row.stopped && <p className="cm-meta">仅 {row.metered} 次运行返回了令牌用量。</p>}
      </article>)}
      <p className="cm-footnote">来源 · Pi 运行记录。按运行编号去重，合计各轮模型用量，输入含缓存。未知用量或费用留空。</p>
    </>}
  </>
}
