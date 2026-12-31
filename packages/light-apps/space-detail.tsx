"use client"

import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { useShortcut } from '@ui-sdk/react/shortcuts'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { jsonPost } from '../contracts/index.ts'
import { Confirm, useDirectoryBack } from '../directory/Confirm.tsx'
import '../directory/directory.css'
import { Button, IconButton, Input } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { ArrowLeft, Check, ChevronDown, Plus, UsersRound, X } from '../ui/icons.tsx'
import { listLimits } from './limits.ts'
import { SpaceMembers } from './space-members.tsx'
import {
  inaccessible, problem, ReadNotice, roleName, spacesPath, useSpaceData, useSpaceWrite, type Detail,
} from './space-shared.tsx'
import type { SpaceProps } from './Spaces.tsx'
import type { LocalList } from './store.ts'
import type { WidgetState } from './widgets/types.ts'

type Props = SpaceProps & { id: string; back: () => void }
type Items = LocalList['items']
type Edit = { type: 'add' | 'check' | 'remove'; item: Items[number] }
type Pending = { version: number; state: WidgetState; edit?: Edit }

function latest(previous: Detail, next: Detail) {
  return previous.version > next.version ? previous : next
}

function Back({ back }: Pick<Props, 'back'>) {
  return <Button variant="ghost" autoFocus onClick={back}>
    <ArrowLeft aria-hidden="true" />{t('返回空间列表', 'Back to spaces')}
  </Button>
}

export function SpaceDetail(props: Props) {
  const path = spacesPath + '/' + encodeURIComponent(props.id)
  const source = useSpaceData<Detail>(props.api, path, props.revision, latest)
  useDirectoryBack(!source.data, props.back)
  return <section className="space-page">
    {source.data ? <Editor key={source.data.role} {...props} path={path} detail={source.data} source={source} />
      : <><Back back={props.back} /><ReadNotice {...source} /></>}
  </section>
}

function Editor({ api, userId, revision, back, renderWidget, path, detail, source }: Props & {
  path: string
  detail: Detail
  source: ReturnType<typeof useSpaceData<Detail>>
}) {
  const [members, showMembers] = useState(false)
  const [pending, setPending] = useState<Pending>()
  const current = useRef<Pending>(undefined)
  const notice = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const owner = detail.role === 'owner'
  const readOnly = detail.role === 'viewer'
  const save = useSpaceWrite(api, status => {
    if (inaccessible(status)) source.fail(status)
    else if (status === 409) source.reload()
  })
  const leave = useSpaceWrite(api, status => { if (inaccessible(status)) source.fail(status) })
  useEffect(() => {
    if (save.error !== undefined) notice.current?.focus()
  }, [save.error])

  function returnToList() {
    if (current.current) notice.current?.focus()
    else if (!leave.busy) back()
  }

  function goBack() {
    if (members) {
      showMembers(false)
      trigger.current?.focus()
    } else returnToList()
  }

  useShortcut('escape', goBack)
  const handleBack = useEffectEvent((event: Event) => {
    if (document.querySelector('[role="alertdialog"], [role="dialog"]')) return
    event.preventDefault()
    event.stopImmediatePropagation()
    goBack()
  })
  useEffect(() => {
    const listener = (event: Event) => handleBack(event)
    window.addEventListener('value-brand-back', listener, true)
    return () => window.removeEventListener('value-brand-back', listener, true)
  }, [])

  function remember(change?: Pending) {
    current.current = change
    setPending(change)
  }

  function submit(change: Pending) {
    remember(change)
    const body = save.identified({ version: change.version, state: change.state })
    return save.send<Detail>(path, { ...jsonPost(body), method: 'PUT' }, result => {
      source.setData(value => value && latest(value, result))
      remember()
    })
  }

  async function commit(state: WidgetState) {
    if (readOnly || current.current || !leave.available() || !await submit({ version: detail.version, state })) {
      throw new Error(t('空间更改尚未保存。', 'Changes to the space haven’t been saved.'))
    }
  }

  async function exit() {
    const destination = owner ? path : path + '/members/' + encodeURIComponent(userId)
    await leave.send(destination, { method: 'DELETE' }, back)
  }

  const items = detail.kind === 'list' ? detail.state.items as Items : undefined
  const count = detail.members.length.toLocaleString(getLocale())
  return <>
    <Collapsible open={members} onOpenChange={showMembers}>
      <header className="space-line space-between">
        <Back back={returnToList} />
        <CollapsibleTrigger ref={trigger} data-ui-button="outline">
          <UsersRound aria-hidden="true" />{t('成员', 'Members')} · {count}<ChevronDown size={16} aria-hidden="true" />
        </CollapsibleTrigger>
      </header>
      <h1 dir="auto">{detail.title}</h1>
      <div className="space-line space-meta">
        <span>{roleName(detail.role)}</span>
        {items && <span>{t('已完成 ', 'Done ')}{items.filter(item => item.checked).length}/{items.length}</span>}
        {save.busy && <span role="status">{t('正在保存…', 'Saving…')}</span>}
      </div>
      <CollapsiblePanel>
        <SpaceMembers api={api} path={path} userId={userId} revision={revision} detail={detail}
          reload={source.reload} fail={source.fail} />
      </CollapsiblePanel>
    </Collapsible>
    <ReadNotice {...source} />
    {pending && save.error !== undefined && <div ref={notice} tabIndex={-1} className="space-notice">
      <Review pending={pending} detail={detail} error={save.error} reload={source.reload} submit={submit}
        discard={() => { remember(); save.clear() }} />
    </div>}
    {items ? <Checklist items={save.busy && pending ? pending.state.items as Items : items}
      readOnly={readOnly} disabled={!!pending || leave.busy} change={edit => {
        if (readOnly || current.current || leave.busy) return
        void submit({ version: detail.version, state: { items: applyEdit(items, edit) }, edit })
      }} /> : renderWidget({
        id: detail.id, title: detail.title, html: detail.html!, state: detail.state,
        readOnly: readOnly || save.error !== undefined || leave.busy, commit,
      })}
    <footer className="space-line space-between">
      <Confirm label={owner ? t('删除空间', 'Delete space') : t('退出空间', 'Leave space')}
        title={owner ? t('删除空间「' + detail.title + '」', 'Delete space “' + detail.title + '”')
          : t('退出空间「' + detail.title + '」', 'Leave space “' + detail.title + '”')}
        detail={owner ? t('此操作将永久删除实例上的空间和全部数据，所有成员都将失去访问权限。',
          'This permanently deletes the space and its data from the server for all members.')
          : t('退出后，需要重新接受邀请才能访问这个空间。', 'You’ll need another invitation to access this space again.')}
        disabled={!!pending || leave.busy} onConfirm={exit} />
      {leave.error !== undefined && <p role="alert" className="vb-error">{problem(leave.error)}</p>}
    </footer>
  </>
}

function Checklist({ items, readOnly, disabled, change }: {
  items: Items
  readOnly: boolean
  disabled: boolean
  change: (edit: Edit) => void
}) {
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const full = items.length >= listLimits.count
  const add = t('添加一项', 'Add an item')
  return <>
    {!items.length && <p className="vb-muted">{t('清单还是空的', 'This checklist is empty')}</p>}
    <ul className="space-items space-checklist">{items.map(item => <li key={item.id}>
      <label className="space-choice">
        <Checkbox checked={item.checked} readOnly={readOnly || disabled}
          aria-label={t('勾选「' + item.text + '」', 'Check “' + item.text + '”')}
          onCheckedChange={value => change({ type: 'check', item: { ...item, checked: value === true } })}>
          <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
        </Checkbox>
        <span dir="auto">{item.text}</span>
      </label>
      {!readOnly && <IconButton aria-label={t('移除「' + item.text + '」', 'Remove “' + item.text + '”')}
        disabled={disabled} data-agent-confirm={t('从共享清单移除「' + item.text + '」', 'Remove “' + item.text + '” from this space')}
        onClick={() => change({ type: 'remove', item })}><X aria-hidden="true" /></IconButton>}
    </li>)}</ul>
    {!readOnly && <form className="space-add" onSubmit={event => {
      event.preventDefault()
      const text = draft.trim()
      if (!text || composing.current || full || disabled) return
      change({ type: 'add', item: { id: crypto.randomUUID(), text, checked: false } })
      setDraft('')
      input.current?.focus()
    }}>
      <Input ref={input} value={draft} disabled={full} aria-label={add} placeholder={add} maxLength={listLimits.item}
        autoComplete="off" enterKeyHint="done" onValueChange={(value, details) => {
          if (value.length > listLimits.item) details.cancel()
          else setDraft(value)
        }} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
      <IconButton variant="primary" aria-label={t('添加到清单', 'Add to checklist')} type="submit"
        disabled={full || disabled || !draft.trim()}><Plus aria-hidden="true" /></IconButton>
    </form>}
    {full && !readOnly && <small role="status">{t('最多 100 项', 'Limit of 100 items')}</small>}
  </>
}

// Each write is one user action. Reapply just that item, keeping other members’ edits.
function applyEdit(items: Items, { type, item }: Edit) {
  const existing = items.find(entry => entry.id === item.id)
  if (type === 'remove') return existing ? items.filter(entry => entry.id !== item.id) : items
  if (!existing) return [...items, item]
  if (type === 'add' || existing.checked === item.checked) return items
  return items.map(entry => entry.id === item.id ? { ...entry, checked: item.checked } : entry)
}

function editLabel({ type, item }: Edit, items: Items) {
  const title = t('「' + item.text + '」', ' “' + item.text + '”')
  if (type === 'remove') return t('移除', 'Remove') + title
  if (type === 'add') return t('添加', 'Add') + title
  const restore = items.some(entry => entry.id === item.id) ? '' : t('恢复已删除条目并', 'Restore and ')
  return restore + (item.checked ? t('勾选', 'Check') : t('取消勾选', 'Uncheck')) + title
}

function Review({ pending, detail, error, reload, submit, discard }: {
  pending: Pending
  detail: Detail
  error: number
  reload: () => void
  submit: (change: Pending) => void
  discard: () => void
}) {
  const newer = detail.version > pending.version
  const conflict = error === 409 || newer
  const items = detail.state.items as Items
  const updated = pending.edit && applyEdit(items, pending.edit)
  const full = updated && updated.length > listLimits.count
  const apply = !newer ? t('重试保存', 'Retry save') : updated ? t('应用我的更改', 'Apply my change')
    : t('用我的数据覆盖', 'Replace with my data')
  if (newer && updated && items === updated) return <>
    <p role="status">{t('最新清单已包含本次更改。', 'The latest checklist already includes this change.')}</p>
    <Button onClick={discard}>{t('继续编辑', 'Continue editing')}</Button>
  </>
  return <>
    <p role="alert">{conflict ? t('空间有更新，请核对本次更改。', 'The space changed. Review your edit.') : problem(error)}</p>
    <strong>{t('我的更改', 'My change')}</strong>
    {pending.edit ? <p>{editLabel(pending.edit, items)}</p>
      : <pre tabIndex={0} data-agent-hidden>{JSON.stringify(pending.state, null, 2)}</pre>}
    {newer && <>
      <strong>{t('空间最新版本', 'Latest in the space')}</strong>
      {updated ? <p>{t('请核对下方清单。', 'Review the checklist below.')}</p>
        : <pre tabIndex={0} data-agent-hidden>{JSON.stringify(detail.state, null, 2)}</pre>}
    </>}
    {full && <p>{t('清单已满，最多 100 项。', 'This checklist has reached its 100-item limit.')}</p>}
    <div className="space-line">
      {conflict && !newer ? <Button onClick={reload}>{t('获取最新版本', 'Get latest version')}</Button>
        : <Button variant="primary" disabled={full} data-agent-confirm={apply} onClick={() => {
          submit({ ...pending, version: detail.version, state: updated ? { items: updated } : pending.state })
        }}>{apply}</Button>}
      <Button onClick={discard} data-agent-confirm={t('放弃未保存的更改', 'Discard unsaved changes')}>
        {t('放弃我的更改', 'Discard my change')}
      </Button>
    </div>
  </>
}
