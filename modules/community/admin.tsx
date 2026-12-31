import { useState } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { Button, Input, Textarea } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { ArrowUpRight, MessageCircle, Plus } from '../../packages/ui/icons'
import type { Entry, Member, Ticket, Workspace } from './model.ts'
import { dateLabel, errorMessage, number, statusLabel } from './labels.tsx'
import { CheckOption, Choice, Loading, LongText, Modal, Quantity, SaveForm, TextField, chat, uid, usePage } from './controls.tsx'
import { SharedContent } from './handoff.tsx'
import { Assistants } from './operations.tsx'
import { Requests, Usage } from './statistics.tsx'
import { ModelAccounts } from './ModelAccounts.tsx'
import { Analysis } from './analysis.tsx'
import { EventDesk } from './EventDesk.tsx'
import { CommunityDevices } from './CommunityDevices.tsx'

function Review({ view, ticket, close }: { view: ViewProps; ticket: Ticket; close: () => void }) {
  const [reply, setReply] = useState(ticket.pendingReply ?? ticket.draft ?? '')
  const [preview, setPreview] = useState(Boolean(ticket.pendingReply))
  const description = t('收件人 · ' + ticket.member.name + '（一对一私聊）', 'To ' + ticket.member.name + ' · Private chat')
  const invalid = !reply.trim() || reply.length > 2000
  if (preview) return <SaveForm key="send" title={t('核对回复', 'Review message')} description={description}
    view={view} done={close} cancel={ticket.pendingReply ? undefined : () => setPreview(false)}
    path={'/admin/requests/' + encodeURIComponent(ticket.id) + '/reply'}
    value={() => ({ version: ticket.version, text: reply.trim(), confirmed: true })}
    label={t('确认发送', 'Confirm and send')} success={t('已发送给会员', 'Reply sent to member')}>
    {ticket.pendingReply && <p className="cm-warning">{t('上次发送的回执尚未确认，重试将核对同一条消息。',
      'Delivery is unconfirmed. Retrying checks the same message.')}</p>}
    <div className="cm-share">{reply.trim()}</div>
  </SaveForm>
  return <Modal key="edit" title={ticket.draft ? t('审阅运营助手草稿', 'Review assistant draft') : t('回复会员', 'Reply to member')}
    description={description} close={close} onSubmit={event => {
      event.preventDefault()
      if (!invalid) setPreview(true)
    }} actions={<>
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" type="submit" disabled={invalid}>{t('预览回复', 'Preview reply')}</Button>
    </>}>
    <p>{ticket.summary}</p>
    <Field className="cm-field" invalid={!!reply && invalid || undefined}>
      <FieldLabel>{t('回复内容', 'Reply')}</FieldLabel>
      <Textarea rows={6} value={reply} onValueChange={setReply} maxLength={2000} required />
      <FieldError>{t('请填写有效的回复。', 'Enter a valid reply.')}</FieldError>
      <FieldDescription className="cm-count cm-meta">{number(reply.length)} / {number(2000)}</FieldDescription>
    </Field>
  </Modal>
}

function Inbox({ view, tickets }: { view: ViewProps; tickets: Ticket[] }) {
  const [review, setReview] = useState<Ticket>()
  const [resolve, setResolve] = useState<Ticket>()
  async function accept(ticket: Ticket) {
    try {
      await view.api('/api/community/admin/requests/' + encodeURIComponent(ticket.id) + '/status',
        jsonPost({ status: '跟进中', version: ticket.version }))
      view.refresh()
      view.toast(t('已接手服务请求', 'Request accepted'))
    } catch (error) {
      view.toast(errorMessage(error))
    }
  }
  if (!tickets.length) return <p className="cm-meta">{t('目前没有分配给你的服务请求。', 'No requests are assigned to you.')}</p>
  return <>
    {tickets.map(ticket => <article className="cm-line" key={ticket.id}>
      <div className="cm-between">
        <h3>{ticket.member.name}</h3>
        <span className="cm-status" data-status={ticket.status}>{statusLabel(ticket.status)}</span>
      </div>
      <div className="cm-between">
        <span className="cm-meta">{dateLabel(ticket.createdAt)}</span>
        <Button variant="plain" className="cm-link" onClick={() => view.openRoom(ticket.roomId)}>
          {t('查看私聊', 'Open chat')}<ArrowUpRight size={16} aria-hidden="true" />
        </Button>
      </div>
      <SharedContent share={ticket} />
      {ticket.pendingReply && <Button variant="primary" onClick={() => setReview(ticket)}>{t('核对上次回复', 'Verify last reply')}</Button>}
      {!ticket.pendingReply && ticket.status !== '已办结' && <div className="cm-row cm-ticket-actions">
        {ticket.status === '待接手' ? <Button data-agent-confirm={t('接手此服务请求', 'Accept this service request')} onClick={() => accept(ticket)}>
          {t('接手请求', 'Accept request')}
        </Button> : <Button variant="ghost" onClick={() => setResolve(ticket)}>{t('标记办结', 'Resolve')}</Button>}
        <Button data-agent-confirm={t('请运营助手为此请求拟稿', 'Ask the operations assistant to draft a reply')}
          onClick={() => chat(view, undefined, t(
            '请用 community_requests 查找编号 ' + ticket.id + ' 的服务请求，拟一份简洁、体贴的回复，用 community_draft 将草稿保存到工作台，待我审阅。',
            'Use community_requests to find request ' + ticket.id + '. Draft a concise, considerate reply and save it with community_draft for my review.',
          ))}>{t('请助手拟稿', 'Ask for draft')}</Button>
        <Button variant="primary" onClick={() => setReview(ticket)}>
          {ticket.draft ? t('审阅草稿', 'Review draft') : t('撰写回复', 'Write reply')}
        </Button>
      </div>}
    </article>)}
    {review && <Review view={view} ticket={review} close={() => setReview(undefined)} />}
    {resolve && <SaveForm view={view} title={t('办结服务请求？', 'Resolve this request?')}
      description={resolve.member.name + ' · ' + dateLabel(resolve.createdAt)} danger done={() => setResolve(undefined)}
      path={'/admin/requests/' + encodeURIComponent(resolve.id) + '/status'} label={t('确认办结', 'Confirm resolution')}
      value={() => ({ status: '已办结', version: resolve.version })} success={t('服务已办结', 'Request resolved')}>
      <p>{resolve.summary}</p>
      <p className="cm-warning">{t('会员将看到办结状态。办结后无法再通过此请求回复。',
        'The member will see this request as resolved. You won’t be able to reply through it again.')}</p>
      {resolve.draft && <p className="cm-danger">{t('尚未发送的草稿将被清除。', 'The unsent draft will be discarded.')}</p>}
    </SaveForm>}
  </>
}

function Members({ view, data }: { view: ViewProps; data: Workspace }) {
  const [member, setMember] = useState<Member>()
  const [search, setSearch] = useState('')
  const query = search.trim().toLocaleLowerCase(getLocale())
  const members = data.members.filter(user => [user.name, user.groupName, user.advisor?.name ?? '']
    .some(text => text.toLocaleLowerCase(getLocale()).includes(query)))
  const filter = t('搜索会员、分组或顾问', 'Search members, groups or advisors')
  return <>
    {(search || data.members.length > 8) && <Input type="search" value={search} onValueChange={setSearch} aria-label={filter} placeholder={filter} />}
    {!members.length && <p className="cm-meta" role="status">{query ? t('没有匹配的会员。', 'No matching members.') : t('暂无会员。', 'No members yet.')}</p>}
    {members.map(user => <div className="cm-line cm-between" key={user.id}>
      <div><h3>{user.name}</h3><p className="cm-meta">{user.groupName} · {user.advisor?.name ?? t('待分配', 'Unassigned')}</p></div>
      <Button aria-label={t('配置会员 · ', 'Configure member · ') + user.name} onClick={() => setMember(user)}>{t('分组与顾问', 'Group and advisor')}</Button>
    </div>)}
    {member && <SaveForm title={t('会员配置 · ', 'Member settings · ') + member.name}
      description={t('新顾问需经会员另行确认，才能收到转交内容。', 'Sharing with a new advisor requires fresh confirmation from the member.')}
      view={view} done={() => setMember(undefined)} path={'/admin/members/' + encodeURIComponent(member.id)}
      value={form => ({ ...Object.fromEntries(form), version: member.version })}
      label={t('保存会员配置', 'Save member settings')} success={t('会员配置已更新', 'Member settings updated')}>
      <TextField label={t('权益分组', 'Benefit group')} name="groupName" initial={member.groupName} max={40} />
      <Choice label={t('专属顾问', 'Personal advisor')} name="advisorId" initial={member.advisor?.id} options={data.advisors.map(item => [item.id, item.name])} />
    </SaveForm>}
  </>
}

function entryLabels() {
  return {
    benefit: t('会员权益', 'Member benefit'), guide: t('知识指引', 'Guide'), public: t('社群公开', 'Community-wide'),
    group: t('指定分组', 'Specific group'), internal: t('内部运营', 'Operations only'),
  }
}

function EditEntry({ view, entry, close }: { view: ViewProps; entry: Entry; close: () => void }) {
  const [audience, setAudience] = useState<string>(entry.audience)
  const [group, setGroup] = useState(entry.groupName)
  const [confirmed, setConfirmed] = useState(false)
  const broader = entry.version > 0 && entry.audience !== 'public' && (
    audience === 'public' || (audience === 'group' && !!group.trim() && (entry.audience !== 'group' || group.trim() !== entry.groupName))
  )
  const labels = entryLabels()
  return <SaveForm title={entry.version ? t('编辑社群内容', 'Edit community content') : t('新增社群内容', 'Add community content')}
    view={view} done={close} path="/admin/entries" label={t('保存内容', 'Save content')} success={t('社群内容已更新', 'Community content updated')}
    disabled={broader && !confirmed} value={form => ({ groupName: '', ...Object.fromEntries(form), id: entry.id, version: entry.version })}>
    <Choice label={t('内容类型', 'Content type')} name="kind" options={[[ 'benefit', labels.benefit ], [ 'guide', labels.guide ]]} initial={entry.kind} />
    <TextField label={t('标题', 'Title')} name="title" initial={entry.title} />
    <TextField label={t('正文', 'Body')} name="body" max={3000} multiline initial={entry.body} />
    <Choice label={t('可见范围', 'Visibility')} name="audience"
      options={[[ 'public', labels.public ], [ 'group', labels.group ], [ 'internal', labels.internal ]]}
      value={audience} change={value => {
        setAudience(value)
        setConfirmed(false)
      }} />
    {audience === 'group' && <TextField label={t('授权分组', 'Authorized group')} name="groupName" initial={group} max={40}
      change={value => {
        setGroup(value)
        setConfirmed(false)
      }} />}
    {broader && <CheckOption checked={confirmed} set={setConfirmed} text={audience === 'public'
      ? t('确认向所有社群成员公开此内容', 'Share this content with all community members')
      : t('确认向「' + group.trim() + '」分组开放此内容', 'Share this content with the “' + group.trim() + '” group')} />}
  </SaveForm>
}

function EventForm({ view, id, close }: { view: ViewProps; id: string; close: () => void }) {
  return <SaveForm title={t('新增活动', 'New event')} view={view} done={close} path="/admin/events"
    label={t('发布活动', 'Publish event')} success={t('活动已开放预约', 'Event open for booking')}
    value={form => ({ id, title: form.get('title'), category: form.get('category'), start: form.get('start'),
      location: form.get('location'), description: form.get('description'), capacity: Number(form.get('quantity')) })}>
    <TextField label={t('活动名称', 'Event name')} name="title" />
    <TextField label={t('活动类别', 'Category')} name="category" placeholder={t('展览、沙龙、音乐会等', 'Exhibition, salon, concert…')} />
    <TextField label={t('开场时间（北京时间）', 'Start time (Beijing)')} name="start" type="datetime-local"
      validate={value => value && !(Date.parse(value + ':00+08:00') > Date.now()) ? t('请设置未来的活动时间。', 'Choose a future start time.') : ''} />
    <TextField label={t('地点', 'Location')} name="location" />
    <Quantity label={t('总席位', 'Capacity')} min={1} max={10000} initial={12} />
    <TextField label={t('活动介绍', 'Event description')} name="description" multiline max={500} />
  </SaveForm>
}

function Content({ view, data }: { view: ViewProps; data: Workspace }) {
  const [entry, setEntry] = useState<Entry>()
  const [newEvent, setNewEvent] = useState<string>()
  const labels = entryLabels()
  return <>
    <div className="cm-between">
      <h2>{t('开放预约', 'Open for booking')}</h2>
      <Button onClick={() => setNewEvent(uid())}><Plus size={16} aria-hidden="true" />{t('新增活动', 'Add event')}</Button>
    </div>
    {!data.events.length && <p className="cm-meta">{t('暂无开放预约的活动。', 'No events are open for booking.')}</p>}
    {data.events.map(event => <div className="cm-line cm-between" key={event.id}>
      <div><h3>{event.title}</h3><p className="cm-meta">{dateLabel(event.start)} · {event.location}</p></div>
      <span className="cm-meta">{t('已约 ', 'Booked ')}{number(event.capacity - event.remaining)} / {number(event.capacity)}{t(' 席', ' seats')}</span>
    </div>)}
    <div className="cm-between cm-subheading">
      <h2>{t('权益与知识', 'Benefits and guides')}</h2>
      <Button onClick={() => setEntry({ id: uid(), kind: 'guide', audience: 'internal', title: '', body: '', groupName: '', version: 0 })}>
        <Plus size={16} aria-hidden="true" />{t('新增内容', 'Add content')}
      </Button>
    </div>
    {!data.entries.length && <p className="cm-meta">{t('暂无社群内容。', 'No community content yet.')}</p>}
    {data.entries.map(item => <article className="cm-line" key={item.id}>
      <div className="cm-between">
        <div><h3>{item.title}</h3>
          <span className="cm-meta">{labels[item.kind]} · {item.audience === 'group' ? item.groupName : labels[item.audience]}</span>
        </div>
        <Button aria-label={t('编辑 · ', 'Edit · ') + item.title} onClick={() => setEntry(item)}>{t('编辑', 'Edit')}</Button>
      </div>
      <LongText text={item.body} label={item.title} />
    </article>)}
    {entry && <EditEntry view={view} entry={entry} close={() => setEntry(undefined)} />}
    {newEvent && <EventForm view={view} id={newEvent} close={() => setNewEvent(undefined)} />}
  </>
}

export function Admin({ view }: { view: ViewProps }) {
  const [month, setMonth] = useState('')
  const { data, error, retry } = usePage<Workspace>(view, '/api/community/admin' + (month ? '?month=' + encodeURIComponent(month) : ''))
  if (!data) return <Loading error={error} retry={retry} />
  return <>
    <div className="cm-between cm-heading">
      <h1>{t('运营工作台', 'Operations')}</h1>
      <Button variant="primary" onClick={() => chat(view)}><MessageCircle size={16} aria-hidden="true" />{t('运营助手', 'Operations assistant')}</Button>
    </div>
    {error && <Loading error={error} retry={retry} />}
    <Tabs defaultValue="analysis">
      <TabsList aria-label={t('管理面板', 'Admin panel')} className="cm-admin-tabs">
        <TabsTab value="analysis">{t('活动报表', 'Attendance')}</TabsTab>
        <TabsTab value="events">{t('活动现场', 'Event desk')}</TabsTab>
        <TabsTab value="inbox">{t('服务请求', 'Requests')}</TabsTab>
        <TabsTab value="members">{t('会员管理', 'Members')}</TabsTab>
        <TabsTab value="content">{t('内容配置', 'Content')}</TabsTab>
        <TabsTab value="assistants">{t('助手配置', 'Assistants')}</TabsTab>
        <TabsTab value="devices">{t('社群执行设备', 'Community devices')}</TabsTab>
        <TabsTab value="accounts">{t('模型账户', 'Model accounts')}</TabsTab>
        <TabsTab value="usage">{t('运行与用量', 'Runs & usage')}</TabsTab>
      </TabsList>
      <TabsPanel value="analysis"><Analysis view={view} report={data.report} month={month} setMonth={setMonth} failed={!!error} /></TabsPanel>
      <TabsPanel value="events"><EventDesk view={view} /></TabsPanel>
      <TabsPanel value="inbox">
        <Requests view={view} tickets={data.tickets}>{tickets => <Inbox view={view} tickets={tickets} />}</Requests>
      </TabsPanel>
      <TabsPanel value="members"><Members view={view} data={data} /></TabsPanel>
      <TabsPanel value="content"><Content view={view} data={data} /></TabsPanel>
      <TabsPanel value="assistants"><Assistants view={view} /></TabsPanel>
      <TabsPanel value="devices"><CommunityDevices key={view.user.id} view={view} /></TabsPanel>
      <TabsPanel value="accounts"><ModelAccounts view={view} /></TabsPanel>
      <TabsPanel value="usage"><Usage view={view} /></TabsPanel>
    </Tabs>
  </>
}
