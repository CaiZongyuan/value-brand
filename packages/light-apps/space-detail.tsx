"use client"

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { useShortcut } from '@ui-sdk/react/shortcuts'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { jsonPost } from '../contracts/index.ts'
import type { SpaceItem, SpaceItemChange, SpaceItemCommand } from '../contracts/spaces.ts'
import { Confirm, useDirectoryBack } from '../directory/Confirm.tsx'
import '../directory/directory.css'
import { Button, IconButton } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { ArrowLeft, ChevronDown, RefreshCw, UsersRound } from '../ui/icons.tsx'
import { Checklist, type Rename } from './space-checklist.tsx'
import { compareEdit, editList, type Comparison, type ItemEdit, type Pending } from './space-edit.ts'
import { SpaceMembers } from './space-members.tsx'
import {
  inaccessible, problem, ReadNotice, roleName, spacesPath, useSpaceData, useSpaceWrite, type Detail,
} from './space-shared.tsx'
import type { SpaceProps } from './Spaces.tsx'
import type { WidgetState } from './widgets/types.ts'

type Props = SpaceProps & { id: string; back: () => void }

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
    {source.data ? <Editor key={JSON.stringify([source.data.role, source.data.itemGrant])}
      {...props} path={path} detail={source.data} source={source} />
      : <><Back back={props.back} /><ReadNotice {...source} /></>}
  </section>
}

function Editor({ api, userId, revision, back, renderWidget, path, detail, source }: Props & {
  path: string
  detail: Detail
  source: ReturnType<typeof useSpaceData<Detail>>
}) {
  const [members, showMembers] = useState(false)
  const [rename, setRename] = useState<Rename>()
  const [pending, setPending] = useState<Pending>()
  const current = useRef<Pending>(undefined)
  const notice = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const owner = detail.role === 'owner'
  const readOnly = detail.role === 'viewer'
  const items = detail.kind === 'list' ? detail.state.items as SpaceItem[] : undefined
  const save = useSpaceWrite(api, status => {
    if (inaccessible(status)) source.fail(status)
    else if (status === 409) source.reload()
  })
  const leave = useSpaceWrite(api, status => { if (inaccessible(status)) source.fail(status) })
  const newer = !!pending && detail.version > pending.version
  const comparison = newer && pending?.edit && items ? compareEdit(pending.edit, items) : undefined
  const checkVersion = detail.itemGrant !== undefined && !!pending?.edit && !pending.reviewOnly && save.error === 409
  const reconcile = checkVersion && source.fresh && newer
  const checking = reconcile || (checkVersion && !source.fresh && source.error === undefined)
  const reconcileEdit = useEffectEvent(() => {
    if (!pending || !comparison) return
    if (comparison.result === 'merge' && !comparison.full && comparison.retry) {
      void submit({ ...editList(detail, comparison.retry), reviewOnly: true })
    } else {
      // Later notifications must not apply an edit already handed to the user for review.
      remember({ ...pending, reviewOnly: true })
    }
  })
  useEffect(() => {
    if (reconcile) reconcileEdit()
  }, [reconcile])
  useEffect(() => {
    if (save.error !== undefined && !checking) notice.current?.focus()
  }, [save.error, checking])

  function returnToList() {
    if (rename) setRename(undefined)
    else if (current.current) notice.current?.focus()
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
    if (!save.available() || !leave.available() || readOnly) return false
    remember(change)
    function accept(result: Detail) {
      source.setData(value => value && value.role === detail.role && value.itemGrant === detail.itemGrant
        ? latest(value, result) : value)
      remember()
    }
    if (change.edit && detail.itemGrant !== undefined) {
      const command: SpaceItemCommand = save.identified({
        version: change.version, itemGrant: detail.itemGrant, change: change.edit.change,
      })
      return save.send<Detail>(path + '/items', jsonPost(command), accept)
    }
    const body = save.identified({ version: change.version, state: change.state })
    return save.send<Detail>(path, { ...jsonPost(body), method: 'PUT' }, accept)
  }

  function changeItem(base: Detail, change: SpaceItemChange) {
    if (readOnly || current.current || !leave.available() || base.itemGrant !== detail.itemGrant) return
    const edit = editList(base, change)
    if (base.version < detail.version) {
      remember(edit)
      save.setError(409)
    } else void submit(edit)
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

  const count = detail.members.length.toLocaleString(getLocale())
  const visible = items && save.busy && pending && !newer ? pending.state.items as SpaceItem[] : items
  return <>
    <Collapsible open={members} onOpenChange={showMembers}>
      <header className="space-line space-between">
        <Back back={returnToList} />
        <div className="space-line">
          <IconButton aria-label={t('刷新空间', 'Refresh space')} onClick={source.reload}><RefreshCw aria-hidden="true" /></IconButton>
          <CollapsibleTrigger ref={trigger} data-ui-button="outline">
            <UsersRound aria-hidden="true" />{t('成员', 'Members')} · {count}<ChevronDown size={16} aria-hidden="true" />
          </CollapsibleTrigger>
        </div>
      </header>
      <h1 dir="auto">{detail.title}</h1>
      <div className="space-line space-meta">
        <strong className="space-role">{roleName(detail.role)}</strong>
        {visible && <span>{t('已完成 ', 'Done ')}{visible.filter(item => item.checked).length}/{visible.length}</span>}
        {save.busy && <span role="status">{t('正在保存…', 'Saving…')}</span>}
        {checking && <span role="status">{t('正在核对最新版本…', 'Checking the latest version…')}</span>}
      </div>
      <CollapsiblePanel>
        <SpaceMembers api={api} path={path} userId={userId} revision={revision} detail={detail}
          reload={source.reload} fail={source.fail} />
      </CollapsiblePanel>
    </Collapsible>
    <ReadNotice {...source} />
    {pending && save.error !== undefined && !checking && <div ref={notice} tabIndex={-1} className="space-notice">
      <Review pending={pending} detail={detail} error={save.error} reload={source.reload} submit={submit}
        comparison={comparison} fresh={source.fresh} newer={newer}
        discard={() => { remember(); save.clear() }} />
    </div>}
    {visible ? <Checklist items={visible} detail={detail} rename={rename} setRename={setRename}
      disabled={!!pending || leave.busy} change={changeItem} /> : renderWidget({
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
        disabled={!!pending || !!rename || leave.busy} onConfirm={exit} />
      {leave.error !== undefined && <p role="alert" className="vb-error">{problem(leave.error)}</p>}
    </footer>
  </>
}

function editLabel({ change, before, item }: ItemEdit) {
  const title = t('「' + item.text + '」', ' “' + item.text + '”')
  if (change.op === 'remove') return t('移除', 'Remove') + title
  if (change.op === 'add') return t('添加', 'Add') + title
  if (change.op === 'rename') return t('将「' + before?.text + '」改为', 'Rename “' + before?.text + '” to') + title
  return (item.checked ? t('勾选', 'Check') : t('取消勾选', 'Uncheck')) + title
}

function latestItem(latest: SpaceItem | undefined, edit: ItemEdit) {
  if (latest) return <><bdi>{latest.text}</bdi> · {latest.checked ? t('已完成', 'Done') : t('未完成', 'Not done')}</>
  if (edit.change.op === 'add') return t('清单中还没有此项', 'Not on the checklist yet')
  return t('此项已被移除', 'Item removed')
}

function Review({ pending, detail, comparison, newer, fresh, error, reload, submit, discard }: {
  pending: Pending
  detail: Detail
  comparison?: Comparison
  newer: boolean
  fresh: boolean
  error: number
  reload: () => void
  submit: (change: Pending) => void
  discard: () => void
}) {
  if (fresh && comparison?.result === 'applied') return <>
    <p role="status">{t('最新清单已包含本次更改。', 'The latest checklist already includes this change.')}</p>
    <Button onClick={discard}>{t('继续编辑', 'Continue editing')}</Button>
  </>
  const conflict = error === 409
  const restore = comparison?.retry?.op === 'add' && pending.edit?.change.op !== 'add'
  let apply = t('重试保存', 'Retry save')
  if (conflict && !pending.edit) apply = t('用我的数据覆盖', 'Replace with my data')
  else if (conflict && restore) apply = t('恢复此项并应用更改', 'Restore and apply my change')
  else if (conflict) apply = t('应用我的更改', 'Apply my change')

  function retry() {
    // An interrupted save may have committed. Only a version conflict justifies a new payload.
    if (!conflict) submit(pending)
    else if (comparison?.retry) submit(editList(detail, comparison.retry))
    else if (!pending.edit) submit({ ...pending, version: detail.version })
  }

  return <>
    <p role="alert">{conflict ? t('空间有更新，请核对本次更改。', 'The space changed. Review your edit.') : problem(error)}</p>
    <div className="space-versions">
      <div>
        <strong>{t('我的更改', 'My change')}</strong>
        {pending.edit ? <p dir="auto">{editLabel(pending.edit)}</p>
          : <pre tabIndex={0} data-agent-hidden>{JSON.stringify(pending.state, null, 2)}</pre>}
      </div>
      {newer && <div>
        <strong>{t('空间最新版本', 'Latest in the space')}</strong>
        {pending.edit ? <p>{latestItem(comparison?.latest, pending.edit)}</p>
          : <pre tabIndex={0} data-agent-hidden>{JSON.stringify(detail.state, null, 2)}</pre>}
      </div>}
    </div>
    {comparison?.full && <p>{t('清单已满，最多 100 项。', 'This checklist has reached its 100-item limit.')}</p>}
    <div className="space-line">
      {!fresh || (conflict && !newer) ? <Button onClick={reload}>{t('获取最新版本', 'Get latest version')}</Button>
        : <Button variant="primary" disabled={conflict && !!comparison && (comparison.full || !comparison.retry)}
          data-agent-confirm={apply} onClick={retry}>{apply}</Button>}
      <Button onClick={discard} data-agent-confirm={t('放弃未保存的更改', 'Discard unsaved changes')}>
        {t('放弃我的更改', 'Discard my change')}
      </Button>
    </div>
  </>
}
