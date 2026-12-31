"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { FileInput, FileInputTrigger } from '@ui-sdk/react/file-input'
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { saveAttachment } from '../../apps/mobile/bridge.ts'
import { useDirectoryBack } from '../directory/Confirm.tsx'
import { Button, IconButton, Input, Textarea } from '../ui/controls.tsx'
import { getLocale, t, useLocale } from '../ui/i18n.ts'
import { ArrowLeft, Check, ChevronRight, Download, FileText, ListChecks, PencilLine, Plus, X } from '../ui/icons.tsx'
import {
  deleteList, exportList, importList, ListConflict, listApps, listLimits, listSize, openList,
  saveList, subscribeLists, type ListSeed, type LocalList,
} from './store.ts'
import './view.css'

type ListProps = { scope: string; id: string; seed: ListSeed }
type LibraryProps = {
  scope: string
  onShare?: (list: LocalList) => void
  onCollaborate?: (list: LocalList) => void
  actions?: ReactNode
  widgets?: ReactNode
  hasWidgets?: boolean
  onImportWidget?: (raw: string) => Promise<void>
  modalOpen?: boolean
}

export function InlineList(props: ListProps) {
  return <Editor key={JSON.stringify([props.scope, props.id])} {...props} />
}

export function LocalApps(props: LibraryProps) {
  return <Library key={props.scope} {...props} />
}

function useLocalData<T>(scope: string, read: (initial: boolean) => Promise<T>, paused = false, id?: string) {
  const [data, setData] = useState<T>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const load = useEffectEvent(() => read(data === undefined))
  useEffect(() => {
    if (paused) return
    if (!scope) {
      setFailed(true)
      return
    }
    let request = 0
    async function refresh() {
      const current = ++request
      try {
        const next = await load()
        if (current !== request) return
        setData(next)
        setFailed(false)
      } catch {
        if (current === request) setFailed(true)
      }
    }
    const unsubscribe = subscribeLists(scope, refresh, id)
    window.addEventListener('focus', refresh)
    void refresh()
    return () => {
      request++
      unsubscribe()
      window.removeEventListener('focus', refresh)
    }
  }, [scope, attempt, paused, id])
  return { data, setData, failed, retry: () => setAttempt(value => value + 1) }
}

function ReadStatus({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed ? (
    <div className="local-actions vb-error" role="alert">
      {t('无法读取本机数据。', 'Couldn’t read the data on this device.')}
      <Button onClick={retry}>{t('重试', 'Retry')}</Button>
    </div>
  ) : <p className="vb-muted" role="status">{t('正在读取…', 'Loading…')}</p>
}

function sizeLabel(list: LocalList) {
  return listSize(list).toLocaleString(getLocale()) + t(' 字节', ' bytes')
}

function progress(list: LocalList) {
  const done = list.items.filter(item => item.checked).length
  const count = done.toLocaleString(getLocale()) + '/' + list.items.length.toLocaleString(getLocale())
  return t('已完成 ' + count, count + ' done')
}

function newId() {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
}

async function createBlank(scope: string) {
  const list = await openList(scope, newId(), { title: t('新清单', 'New checklist'), items: [] })
  if (!list) throw new Error()
  try {
    return await saveList(scope, { ...list, saved: true })
  } catch (error) {
    await deleteList(scope, list.id, list.revision).catch(() => {})
    throw error
  }
}

function Library({ scope, onShare, onCollaborate, actions, widgets, hasWidgets, onImportWidget, modalOpen }: LibraryProps) {
  const [active, setActive] = useState<string>()
  const [previous, setPrevious] = useState<string>()
  function back() {
    setPrevious(active)
    setActive(undefined)
  }
  return (
    <div className="local-apps" key={active}>
      {active ? <Editor scope={scope} id={active} onBack={back} onShare={onShare} onCollaborate={onCollaborate} modalOpen={modalOpen} />
        : <AppList scope={scope} previous={previous} open={setActive} actions={actions} widgets={widgets}
            hasWidgets={hasWidgets} onImportWidget={onImportWidget} />}
    </div>
  )
}

function AppList({ scope, previous, open, actions, widgets, hasWidgets, onImportWidget }: LibraryProps & { previous?: string; open: (id: string) => void }) {
  useLocale()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'create' | 'import'>()
  const apps = useLocalData(scope, () => listApps(scope))
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const choose = t('导入 JSON', 'Import JSON')

  async function create(file?: File) {
    setBusy(true)
    setError(undefined)
    try {
      let saved: LocalList
      if (file) {
        const raw = await file.text()
        if (!mounted.current) return
        if (onImportWidget && JSON.parse(raw)?.type === 'fioly-widget') {
          await onImportWidget(raw)
          return
        }
        saved = await importList(scope, raw)
      } else {
        saved = await createBlank(scope)
      }
      if (mounted.current) open(saved.id)
    } catch {
      setError(file ? 'import' : 'create')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="local-page">
      <header className="local-actions local-heading">
        <h1>{t('本机应用', 'Local apps')}</h1>
        <div className="local-actions">
          {actions}
          <Button variant={actions ? 'outline' : 'primary'} disabled={busy} autoFocus={!!previous} onClick={() => create()}>
            <Plus aria-hidden="true" />{t('新建清单', 'New checklist')}
          </Button>
          <FileInput aria-label={choose} value={[]} accept=".json,application/json" maxSize={(onImportWidget ? 2 : 1) * 1024 * 1024} disabled={busy}
            onReject={() => setError('import')} onValueChange={files => { if (files[0]) void create(files[0]) }}>
            <FileInputTrigger data-ui-button="outline"><FileText size={18} aria-hidden="true" />{choose}</FileInputTrigger>
          </FileInput>
        </div>
      </header>
      {widgets}
      {error && <p className="vb-error" role="alert">{error === 'import'
        ? onImportWidget ? t('请选择导出的清单或轻应用 JSON 文件。', 'Choose an exported checklist or app JSON file.')
          : t('导入失败，请选择导出的清单 JSON 文件。', 'Import failed. Choose an exported checklist JSON file.')
        : t('无法新建清单，请重试。', 'Couldn’t create the checklist. Try again.')}</p>}
      {(apps.failed || !apps.data) && <ReadStatus {...apps} />}
      {apps.data?.length === 0 && !apps.failed && !hasWidgets && (
        <div className="local-empty">
          <ListChecks size={36} aria-hidden="true" />
          <p>{t('这台设备上还没有应用', 'No apps on this device yet')}</p>
          <small>{t('试着问助手「旅行要带什么」，再把回复中的清单保存到这里。',
            'Ask your assistant for a packing list, then save it here from the reply.')}</small>
        </div>
      )}
      {!!apps.data?.length && <>
        <h2>{hasWidgets ? t('清单', 'Checklists') : t('最近更新', 'Recently updated')}</h2>
        {apps.data.map(list => {
          const updated = new Date(list.updatedAt).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
          const details = [progress(list), sizeLabel(list), updated].join(' · ')
          const label = t('打开「' + list.title + '」', 'Open “' + list.title + '”')
          return (
            <Button key={list.id} disabled={busy} autoFocus={previous === list.id} variant="plain" className="local-row"
              aria-label={label + ' · ' + details} onClick={() => open(list.id)}>
              <ListChecks aria-hidden="true" />
              <span>
                <strong>{list.title}</strong>
                <small>{details}</small>
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </Button>
          )
        })}
      </>}
    </section>
  )
}

function useChecklist(scope: string, id: string, seed: ListSeed | undefined, paused: boolean) {
  const [pending, setPending] = useState<LocalList>()
  const [failure, setFailure] = useState<'save' | 'conflict'>()
  const latest = useRef<LocalList>(undefined)
  const writing = useRef<Promise<boolean>>(undefined)
  const source = useLocalData(scope, async initial => (await openList(scope, id, initial ? seed : undefined)) ?? null,
    paused || !!pending, id)

  // Keep one write in flight. New edits use its returned revision, never its older field values.
  async function flush() {
    setFailure(undefined)
    try {
      while (latest.current) {
        const snapshot = latest.current
        const saved = await saveList(scope, snapshot)
        if (latest.current === snapshot) {
          latest.current = undefined
          source.setData(saved)
          setPending(undefined)
        } else {
          latest.current = { ...latest.current, revision: saved.revision }
        }
      }
      return true
    } catch (error) {
      setFailure(error instanceof ListConflict ? 'conflict' : 'save')
      return false
    } finally {
      writing.current = undefined
    }
  }

  function save() {
    writing.current ??= flush()
    return writing.current
  }

  function change(fields: Partial<Pick<LocalList, 'title' | 'draft' | 'saved' | 'items'>>) {
    const value = latest.current ?? source.data
    if (!value) return
    latest.current = { ...value, ...fields }
    setPending(latest.current)
    if (!failure) void save()
  }

  function discard() {
    latest.current = undefined
    setPending(undefined)
    setFailure(undefined)
    source.retry()
  }

  return { source, list: pending ?? source.data, change, save, discard, failure, pending, writing }
}

type EditorProps = LibraryProps & { id: string; seed?: ListSeed; onBack?: () => void }

function Editor({ scope, id, seed, onBack, onShare, onCollaborate, modalOpen }: EditorProps) {
  useLocale()
  const [name, setName] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<'delete' | 'changed'>()
  const issue = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const rename = useRef<HTMLButtonElement>(null)
  const { source, list, change, save, discard, failure, pending, writing } = useChecklist(scope, id, seed,
    confirm || deleting || name !== undefined)

  function finishRename() {
    composing.current = false
    setName(undefined)
    requestAnimationFrame(() => rename.current?.focus())
  }

  async function back() {
    if (confirm) return setConfirm(false)
    if (name !== undefined) return finishRename()
    if (failure) return issue.current?.focus()
    if (deleting) return
    if (writing.current && !await writing.current) return
    onBack?.()
  }
  useDirectoryBack(!!onBack && !modalOpen, back)

  async function remove() {
    if (!list) return
    setDeleting(true)
    try {
      await deleteList(scope, id, list.revision)
      onBack?.()
    } catch (error) {
      setError(error instanceof ListConflict ? 'changed' : 'delete')
      setDeleting(false)
    }
  }

  return (
    <section className={onBack ? 'local-page local-editor' : 'local-inline'}>
      {onBack && <header className="local-actions local-heading">
        <Button variant="ghost" onClick={back} disabled={deleting} autoFocus>
          <ArrowLeft aria-hidden="true" />{t('返回应用列表', 'Back to apps')}
        </Button>
        {list && <div className="local-actions">
          <ExportList list={list} disabled={deleting} />
          {onCollaborate && <Button disabled={deleting || !!pending || name !== undefined}
            onClick={() => onCollaborate(list)}>{t('创建协作空间', 'Create shared space')}</Button>}
          {onShare && <Button variant="primary" disabled={!list.items.length || deleting || !!pending || name !== undefined}
            onClick={() => onShare(list)}>{t('分享清单', 'Share list')}</Button>}
        </div>}
      </header>}
      {(source.failed || list === undefined) && <ReadStatus {...source} />}
      {list === null && <p role="status">{t('这份清单已删除。', 'This checklist was deleted.')}</p>}
      {error && <p className="vb-error" role="alert">{error === 'changed'
        ? t('清单有更新，请核对后再删除。', 'Review the updated checklist before deleting it.')
        : t('删除失败，请重试。', 'Couldn’t delete the checklist. Try again.')}</p>}
      {list && <>
        {name === undefined ? (
          <div className="local-title">
            {onBack ? <h1>{list.title}</h1> : <><ListChecks aria-hidden="true" /><h2>{list.title}</h2></>}
            {onBack && <IconButton aria-label={t('重命名清单', 'Rename checklist')} disabled={deleting}
              ref={rename} onClick={() => setName(list.title)}><PencilLine aria-hidden="true" /></IconButton>}
          </div>
        ) : (
          <form className="local-form" onSubmit={event => {
            event.preventDefault()
            if (!name.trim() || composing.current) return
            change({ title: name.trim() })
            finishRename()
          }}>
            <Input autoFocus aria-label={t('清单名称', 'Checklist name')} value={name} maxLength={listLimits.title}
              onValueChange={(value, details) => {
                if (value.length > listLimits.title) details.cancel()
                else setName(value)
              }} onFocus={event => event.currentTarget.select()}
              onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
              onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) finishRename() }} />
            <IconButton aria-label={t('确认改名', 'Save name')} type="submit" disabled={!name.trim()}><Check aria-hidden="true" /></IconButton>
            <IconButton aria-label={t('取消改名', 'Cancel rename')} onClick={finishRename}><X aria-hidden="true" /></IconButton>
          </form>
        )}
        <div className="local-summary">
          <span>{progress(list)}</span>
          <span>{onBack ? t('本机占用 ', 'On this device · ') + sizeLabel(list) : t('更改仅保存在本机', 'Edits stay on this device')}</span>
        </div>
        <ListItems list={list} disabled={deleting} change={change} />
        {failure && <div ref={issue} tabIndex={-1} className="local-actions vb-error" role="alert">
          {failure === 'save' ? <>
            {t('更改尚未保存。', 'Changes haven’t been saved.')}
            <Button onClick={save}>{t('重试保存', 'Retry save')}</Button>
          </> : t('清单已在别处更改。可先导出当前内容。', 'This checklist changed elsewhere. You can export your edits first.')}
          {!onBack && <ExportList list={list} />}
          <Button onClick={discard} data-agent-confirm={t('放弃未保存的更改', 'Discard unsaved changes')}>
            {t('放弃更改并重新加载', 'Discard edits and reload')}
          </Button>
        </div>}
        <footer className="local-actions">
          {onBack ? (
            <ConfirmDelete title={list.title} open={confirm} setOpen={setConfirm} onDelete={remove}
              disabled={deleting || !!pending || name !== undefined} />
          ) : source.data?.saved ? (
            <span role="status"><Check size={16} aria-hidden="true" />{t('已保存到应用', 'Saved to apps')}</span>
          ) : (
            <Button disabled={list.saved || !!failure} onClick={() => change({ saved: true })}>
              {t('保存到应用', 'Save to apps')}
            </Button>
          )}
        </footer>
      </>}
    </section>
  )
}

function ListItems({ list, disabled, change }: {
  list: LocalList
  disabled: boolean
  change: ReturnType<typeof useChecklist>['change']
}) {
  const composing = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const full = list.items.length >= listLimits.count
  const add = t('添加一项', 'Add an item')
  return (
    <>
      <ul className="local-items">
        {list.items.map(item => (
          <li key={item.id}>
            <label>
              <Checkbox checked={item.checked} disabled={disabled}
                aria-label={t('勾选「' + item.text + '」', 'Check “' + item.text + '”')}
                onCheckedChange={checked => change({
                  items: list.items.map(entry => entry.id === item.id ? { ...entry, checked: checked === true } : entry),
                })}>
                <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
              </Checkbox>
              <span>{item.text}</span>
            </label>
            <IconButton aria-label={t('移除「' + item.text + '」', 'Remove “' + item.text + '”')} disabled={disabled}
              data-agent-confirm={t('移除清单项「' + item.text + '」', 'Remove “' + item.text + '” from the checklist')}
              onClick={() => change({ items: list.items.filter(entry => entry.id !== item.id) })}>
              <X aria-hidden="true" />
            </IconButton>
          </li>
        ))}
      </ul>
      <form className="local-form" onSubmit={event => {
        event.preventDefault()
        const text = list.draft.trim()
        if (composing.current || !text || full || disabled) return
        change({ items: [...list.items, { id: newId(), text, checked: false }], draft: '' })
        input.current?.focus()
      }}>
        <Input ref={input} aria-label={add} placeholder={add} value={list.draft} maxLength={listLimits.item}
          disabled={disabled || full} enterKeyHint="done" autoComplete="off" onValueChange={(draft, details) => {
            if (draft.length > listLimits.item) details.cancel()
            else change({ draft })
          }}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
        <IconButton type="submit" variant="primary" aria-label={t('添加到清单', 'Add to checklist')}
          disabled={disabled || full || !list.draft.trim()}><Plus aria-hidden="true" /></IconButton>
      </form>
      {full && <p className="vb-muted" role="status">{t('最多 ' + listLimits.count + ' 项', 'Limit of ' + listLimits.count + ' items')}</p>}
    </>
  )
}

function ExportList({ list, disabled }: { list: LocalList; disabled?: boolean }) {
  const [fallback, setFallback] = useState<string>()
  async function download() {
    setFallback(undefined)
    let raw = ''
    try {
      raw = exportList(list)
      const file = new Blob([raw], { type: 'application/json' })
      const title = list.title.replace(/[\x00-\x1f\\/:*?"<>|]/g, '_')
      await saveAttachment(file, 'list-' + title + '.json')
    } catch {
      setFallback(raw)
    }
  }
  return (
    <>
      <Button onClick={download} disabled={disabled}
        data-agent-confirm={t('导出「' + list.title + '」及草稿', 'Export “' + list.title + '” and its draft')}>
        <Download size={18} aria-hidden="true" />{t('导出 JSON', 'Export JSON')}
      </Button>
      {fallback !== undefined && <div className="local-export">
        <p className="vb-error" role="alert">{fallback
          ? t('文件导出失败，可复制下方 JSON。', 'Export failed. You can copy the JSON below.')
          : t('导出失败，请重试。', 'Export failed. Try again.')}</p>
        {fallback && <Textarea aria-label={t('清单 JSON', 'Checklist JSON')} data-agent-hidden readOnly
          rows={3} value={fallback} onFocus={event => event.currentTarget.select()} />}
      </div>}
    </>
  )
}

function ConfirmDelete({ title, open, setOpen, onDelete, disabled }: {
  title: string
  open: boolean
  setOpen: (open: boolean) => void
  onDelete: () => Promise<void>
  disabled: boolean
}) {
  return (
    <AlertDialog open={open} onOpenChange={(open, details) => {
      setOpen(open)
      if (!open && details.returnValue === 'confirm') void onDelete()
    }}>
      <AlertDialogTrigger data-ui-button="danger" disabled={disabled}>
        {t('删除清单', 'Delete checklist')}
      </AlertDialogTrigger>
      <AlertDialogBackdrop />
      <AlertDialogContent className="local-confirm">
        <AlertDialogTitle>{t('删除「' + title + '」？', 'Delete “' + title + '”?')}</AlertDialogTitle>
        <AlertDialogDescription>{t('此操作将永久删除本机的清单、所有条目和草稿。',
          'This permanently deletes this checklist, its items and its draft from this device.')}</AlertDialogDescription>
        <div className="vb-actions">
          <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
          <AlertDialogClose data-ui-button="danger" value="confirm"
            data-agent-confirm={t('永久删除本机清单「' + title + '」及草稿', 'Permanently delete “' + title + '” and its draft')}>
            {t('确认删除', 'Delete permanently')}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
