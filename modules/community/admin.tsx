import { useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Textarea } from '@ui-sdk/react/textarea'
import { ArrowUpRight, MessageCircle, Plus } from 'lucide-react'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { dateLabel, percentage, type Entry, type Evidence, type Member, type Report, type Ticket, type Workspace } from './model.ts'
import { Choice, Loading, Modal, Quantity, SaveForm, TextField, chat, uid, usePage } from './controls.tsx'
import { SharedContent } from './handoff.tsx'
import { Assistants, Usage } from './operations.tsx'

function Analysis({ view, report, month }: { view: ViewProps; report: Report; month: (value: string) => void }) {
  const [record, setRecord] = useState<Evidence>()
  const lowest = report.categories.find(row => report.lowest.includes(row.category))
  return <>
    <div className="cm-between">
      <h2>活动到场率</h2>
      <Input type="month" className="cm-input cm-month" aria-label="统计月份" defaultValue={report.month}
        onValueChange={value => { if (value) month(value) }} />
    </div>
    <dl className="cm-summary">
      <div><dt>活动场次</dt><dd>{report.eventCount}</dd></div>
      <div><dt>报名总人数</dt><dd>{report.registrations}</dd></div>
      <div><dt>已知签到人数</dt><dd>{report.knownCheckIns}</dd></div>
    </dl>
    {report.missingEvents > 0 && <p className="cm-accent">{report.missingEvents} 场缺少签到记录，签到总数仅含已核对人数。</p>}
    {report.eventCount > 0 ? <>
      <table className="cm-report" aria-label="各类活动报名与签到">
        <thead><tr><th>活动类别</th><th>报名</th><th>有效签到</th><th>到场率</th></tr></thead>
        <tbody>{report.categories.map(item => <tr key={item.category}>
          <th scope="row">{item.category}</th>
          <td>{item.registrations}</td><td>{item.checkedIn ?? '缺失'}</td>
          <td className={report.lowest.includes(item.category) ? 'cm-accent' : undefined}>
            {item.rate === null ? item.quality : percentage(item.rate)}
          </td>
        </tr>)}</tbody>
      </table>
      <div className="cm-between">
        <strong>{lowest && lowest.rate !== null ? `到场率最低 · ${report.lowest.join('、')} ${percentage(lowest.rate)}` : '本月没有可比较的类别'}</strong>
        <Button className="cm-link" data-agent-confirm="向运营助手发送本月分析请求"
          onClick={() => chat(view, undefined, `请查询 ${report.month} 的活动报表，哪类活动到场率最低？请列出数据来源与计算依据。`)}>
          请运营助手分析<ArrowUpRight size={15} aria-hidden="true" />
        </Button>
      </div>
    </> : <p>这个月还没有已开场的活动。</p>}
    <div className="cm-footnote">
      <p>{report.period} · {report.timeZone}</p>
      <p>{report.definition}</p><p>来源 · {report.source}</p>
    </div>
    {report.records.length > 0 && <h3>场次明细</h3>}
    {report.records.map(item => <div className="cm-line cm-between" key={item.id}>
      <div><p>{item.title} · {item.category}</p>
        <span className="cm-meta">{item.date} · 报名 {item.registrations} 人 · {item.checkedIn === null ? '签到缺失' : `签到 ${item.checkedIn} 人`}</span>
      </div>
      {item.registrations > 0 && <Button className="cm-btn" aria-label={'核对签到 · ' + item.title} onClick={() => setRecord(item)}>核对签到</Button>}
    </div>)}
    {record && <Modal title={record.title + ' · 核对签到'} description={record.date + ' · 报名 ' + record.registrations + ' 人'} close={() => setRecord(undefined)}>
      <SaveForm view={view} path={`/admin/events/${record.id}/attendance`} done={() => setRecord(undefined)}
        value={form => ({ checkedIn: Number(form.get('quantity')), version: record.version })} success="签到记录已更新" label="保存签到人数">
        <Quantity label="有效签到人数" initial={record.checkedIn} max={record.registrations} />
      </SaveForm>
    </Modal>}
  </>
}

function Review({ view, ticket, close }: { view: ViewProps; ticket: Ticket; close: () => void }) {
  const [reply, setReply] = useState(ticket.pendingReply ?? ticket.draft ?? '')
  const [preview, setPreview] = useState(Boolean(ticket.pendingReply))
  const description = '收件人 · ' + ticket.member.name + '（一对一私聊）'
  if (preview) return <Modal key="send" title="核对回复" description={description} close={close}>
    <SaveForm view={view} done={close} cancel={ticket.pendingReply ? undefined : () => setPreview(false)} path={`/admin/requests/${ticket.id}/reply`}
      value={() => ({ version: ticket.version, text: reply.trim(), confirmed: true })} label="确认发送" success="已发送给会员">
      {ticket.pendingReply && <p>上次发送的回执尚未确认，重试将核对同一条消息。</p>}
      <div className="cm-share">{reply.trim()}</div>
    </SaveForm>
  </Modal>
  return <Modal key="edit" title={ticket.draft ? '审阅运营助手草稿' : '回复会员'} description={description} close={close}>
    <div className="cm-stack">
      <p>{ticket.summary}</p>
      <Field className="cm-field"><FieldLabel>回复内容</FieldLabel>
        <Textarea className="cm-input" rows={6} value={reply} onValueChange={setReply} maxLength={2000} required />
      </Field>
      <div className="cm-actions">
        <Button className="cm-btn cm-quiet" onClick={close}>取消</Button>
        <Button className="cm-btn cm-primary" disabled={!reply.trim()} onClick={() => setPreview(true)}>预览回复</Button>
      </div>
    </div>
  </Modal>
}

function Inbox({ view, tickets }: { view: ViewProps; tickets: Ticket[] }) {
  const [review, setReview] = useState<Ticket>()
  async function progress(ticket: Ticket) {
    const status = ticket.status === '待接手' ? '跟进中' : '已办结'
    try {
      await view.api(`/api/community/admin/requests/${ticket.id}/status`, jsonPost({ status, version: ticket.version }))
      view.refresh()
      view.toast(status === '已办结' ? '服务已办结' : '已接手服务请求')
    } catch (error) {
      view.toast((error as Error).message)
    }
  }
  if (!tickets.length) return <p>目前没有分配给你的服务请求。</p>
  return <>
    {tickets.map(ticket => <article className="cm-line" key={ticket.id}>
      <div className="cm-between"><h3>{ticket.member.name} · {ticket.status}</h3><span className="cm-meta">{dateLabel(ticket.createdAt)}</span></div>
      <SharedContent share={ticket} />
      <div className="cm-row">
        {ticket.pendingReply && <Button className="cm-btn cm-primary" onClick={() => setReview(ticket)}>核对上次回复</Button>}
        {!ticket.pendingReply && ticket.status !== '已办结' && <>
          <Button className="cm-btn cm-primary" onClick={() => setReview(ticket)}>{ticket.draft ? '审阅草稿' : '撰写回复'}</Button>
          <Button className="cm-btn" data-agent-confirm="请运营助手为此请求拟稿" onClick={() => chat(view, undefined,
            `请用 community_requests 查找编号 ${ticket.id} 的服务请求，拟一份简洁、体贴的回复，用 community_draft 将草稿保存到工作台，待我审阅。`)}>
            请助手拟稿</Button>
          <Button className="cm-btn" data-agent-confirm="更新服务请求进度" onClick={() => progress(ticket)}>
            {ticket.status === '待接手' ? '接手请求' : '标记办结'}</Button>
        </>}
        <Button className="cm-link" onClick={() => view.openRoom(ticket.roomId)}>查看私聊<ArrowUpRight size={15} /></Button>
      </div>
    </article>)}
    {review && <Review view={view} ticket={review} close={() => setReview(undefined)} />}
  </>
}

function Members({ view, data }: { view: ViewProps; data: Workspace }) {
  const [member, setMember] = useState<Member>()
  const close = () => setMember(undefined)
  return <>
    {data.members.map(user => <div className="cm-line cm-between" key={user.id}>
      <div><h3>{user.name}</h3><p className="cm-meta">{user.groupName} · {user.advisor?.name ?? '待分配'}</p></div>
      <Button className="cm-btn" aria-label={'配置会员 · ' + user.name} onClick={() => setMember(user)}>分组与顾问</Button>
    </div>)}
    {member && <Modal title={'会员配置 · ' + member.name} close={close} description="新顾问需经会员另行确认，才能收到转交内容。">
      <SaveForm view={view} done={close} path={`/admin/members/${encodeURIComponent(member.id)}`}
        value={form => ({ ...Object.fromEntries(form), version: member.version })} label="保存会员配置" success="会员配置已更新">
        <TextField label="权益分组" name="groupName" initial={member.groupName} max={40} />
        <Choice label="专属顾问" name="advisorId" initial={member.advisor?.id} options={data.advisors.map(item => [item.id, item.name])} />
      </SaveForm>
    </Modal>}
  </>
}

function EditEntry({ view, entry, close }: { view: ViewProps; entry: Entry; close: () => void }) {
  const [group, setGroup] = useState(entry.audience === 'group')
  return <Modal title={entry.version ? '编辑社群内容' : '新增社群内容'} close={close}>
    <SaveForm view={view} done={close} path="/admin/entries" label="保存内容" success="社群内容已更新"
      value={form => ({ groupName: '', ...Object.fromEntries(form), id: entry.id, version: entry.version })}>
      <Choice label="内容类型" name="kind" options={[[ 'benefit', '会员权益' ], [ 'guide', '知识指引' ]]} initial={entry.kind} />
      <TextField label="标题" name="title" initial={entry.title} />
      <TextField label="正文" name="body" max={3000} multiline initial={entry.body} />
      <Choice label="可见范围" name="audience" options={[[ 'public', '社群公开' ], [ 'group', '指定分组' ], [ 'internal', '内部运营' ]]}
        initial={entry.audience} change={value => setGroup(value === 'group')} />
      {group && <TextField label="授权分组" name="groupName" initial={entry.groupName} max={40} />}
    </SaveForm>
  </Modal>
}

function Content({ view, data }: { view: ViewProps; data: Workspace }) {
  const [entry, setEntry] = useState<Entry>()
  const [newEvent, setNewEvent] = useState<string>()
  return <>
    <div className="cm-between">
      <h2>开放预约</h2>
      <Button className="cm-btn" onClick={() => setNewEvent(uid())}><Plus size={16} />新增活动</Button>
    </div>
    {data.events.map(event => <div className="cm-line cm-between" key={event.id}>
      <div><h3>{event.title}</h3><p className="cm-meta">{dateLabel(event.start)} · {event.location}</p></div>
      <span>已约 {event.capacity - event.remaining} / {event.capacity} 席</span>
    </div>)}
    <div className="cm-between cm-subheading">
      <h2>权益与知识</h2>
      <Button className="cm-btn" onClick={() => setEntry({ id: uid(), kind: 'guide', audience: 'internal',
        title: '', body: '', groupName: '', version: 0 })}><Plus size={16} />新增内容</Button>
    </div>
    {data.entries.map(item => <article className="cm-line" key={item.id}>
      <div className="cm-between">
        <div><h3>{item.title}</h3>
          <span className="cm-meta">{item.kind === 'benefit' ? '会员权益' : '知识指引'} · {item.audience === 'group'
            ? item.groupName : item.audience === 'public' ? '社群公开' : '内部运营'}</span></div>
        <Button className="cm-btn" aria-label={'编辑 · ' + item.title} onClick={() => setEntry(item)}>编辑</Button>
      </div>
      <p>{item.body}</p>
    </article>)}
    {entry && <EditEntry view={view} entry={entry} close={() => setEntry(undefined)} />}
    {newEvent && <Modal title="新增活动" close={() => setNewEvent(undefined)}>
      <SaveForm view={view} done={() => setNewEvent(undefined)} path="/admin/events" label="发布活动" success="活动已开放预约"
        value={form => ({ id: newEvent, title: form.get('title'), category: form.get('category'), start: form.get('start'),
          location: form.get('location'), description: form.get('description'), capacity: Number(form.get('quantity')) })}>
        <TextField label="活动名称" name="title" />
        <TextField label="活动类别" name="category" placeholder="展览、沙龙、音乐会等" />
        <Field className="cm-field"><FieldLabel>开场时间（北京时间）</FieldLabel>
          <Input className="cm-input" name="start" type="datetime-local" required />
        </Field>
        <TextField label="地点" name="location" />
        <Quantity label="总席位" min={1} max={10000} initial={12} />
        <TextField label="活动介绍" name="description" multiline max={500} />
      </SaveForm>
    </Modal>}
  </>
}

export function Admin({ view }: { view: ViewProps }) {
  const [month, setMonth] = useState('')
  const { data, error } = usePage<Workspace>(view, '/api/community/admin' + (month ? '?month=' + encodeURIComponent(month) : ''))
  if (error || !data) return <Loading error={error} retry={view.refresh} />
  return <>
    <div className="cm-between cm-heading">
      <h1>运营工作台</h1>
      <Button className="cm-btn cm-primary" onClick={() => chat(view)}><MessageCircle size={16} />运营助手</Button>
    </div>
    <Tabs defaultValue="analysis">
      <TabsList aria-label="管理面板" className="cm-admin-tabs">
        <TabsTab value="analysis">活动报表</TabsTab>
        <TabsTab value="inbox">服务请求</TabsTab>
        <TabsTab value="members">会员管理</TabsTab>
        <TabsTab value="content">内容配置</TabsTab>
        <TabsTab value="assistants">助手配置</TabsTab>
        <TabsTab value="usage">运行与用量</TabsTab>
      </TabsList>
      <TabsPanel value="analysis"><Analysis view={view} report={data.report} month={setMonth} /></TabsPanel>
      <TabsPanel value="inbox"><Inbox view={view} tickets={data.tickets} /></TabsPanel>
      <TabsPanel value="members"><Members view={view} data={data} /></TabsPanel>
      <TabsPanel value="content"><Content view={view} data={data} /></TabsPanel>
      <TabsPanel value="assistants"><Assistants view={view} /></TabsPanel>
      <TabsPanel value="usage"><Usage view={view} /></TabsPanel>
    </Tabs>
  </>
}
