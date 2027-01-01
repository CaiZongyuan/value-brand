"use client"

import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { useLayoutEffect, useRef, useState } from 'react'
import type { SpaceItem, SpaceItemChange } from '../contracts/spaces.ts'
import { IconButton, Input } from '../ui/controls.tsx'
import { t } from '../ui/i18n.ts'
import { Check, PencilLine, Plus, X } from '../ui/icons.tsx'
import { listLimits } from './limits.ts'
import type { Detail } from './space-shared.tsx'

export type Rename = { base: Detail; item: SpaceItem }

type Props = {
  detail: Detail
  items: SpaceItem[]
  disabled: boolean
  rename?: Rename
  setRename: (rename?: Rename) => void
  change: (base: Detail, change: SpaceItemChange) => void
}

function RenameForm({ rename, cancel, save }: { rename: Rename; cancel: () => void; save: (text: string) => void }) {
  const [value, setValue] = useState(rename.item.text)
  const composing = useRef(false)
  const text = value.trim()
  const valid = !!text && text !== rename.item.text
  return <form className="space-rename" onSubmit={event => {
    event.preventDefault()
    if (valid && !composing.current) save(text)
  }}>
    <Input autoFocus required aria-label={t('条目名称', 'Item name')} autoComplete="off" enterKeyHint="done"
      value={value} maxLength={listLimits.item} onFocus={event => event.currentTarget.select()}
      onValueChange={(next, details) => {
        if (next.length > listLimits.item) details.cancel()
        else setValue(next)
      }} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        if (!composing.current && !event.nativeEvent.isComposing) cancel()
      }} />
    <IconButton type="submit" variant="primary" disabled={!valid} aria-label={t('确认改名', 'Save name')}
      data-agent-confirm={t('将「' + rename.item.text + '」改为「' + text + '」', 'Rename “' + rename.item.text + '” to “' + text + '”')}>
      <Check aria-hidden="true" />
    </IconButton>
    <IconButton aria-label={t('取消改名', 'Cancel rename')} onClick={cancel}><X aria-hidden="true" /></IconButton>
  </form>
}

export function Checklist({ detail, items, disabled, rename, setRename, change }: Props) {
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const restoreFocus = useRef<string>(undefined)
  const readOnly = detail.role === 'viewer'
  const locked = disabled || !!rename
  const full = items.length >= listLimits.count
  const add = t('添加一项', 'Add an item')
  const removed = rename && !items.some(item => item.id === rename.item.id)
  const rows = removed ? [...items, rename.item] : items

  useLayoutEffect(() => {
    if (rename) restoreFocus.current = rename.item.id
    else if (restoreFocus.current) {
      input.current?.focus()
      restoreFocus.current = undefined
    }
  }, [rename])

  return <>
    {!rows.length && <p className="vb-muted">{t('清单还是空的', 'This checklist is empty')}</p>}
    <ul className="space-items space-checklist">{rows.map(item => {
      if (rename?.item.id === item.id) return <li key={item.id} className="space-editing">
        {removed && <small role="status">{t('此项已被移除，保存前请核对。', 'This item was removed. Review before saving.')}</small>}
        <RenameForm rename={rename} cancel={() => setRename()} save={text => {
          setRename()
          change(rename.base, { op: 'rename', itemId: item.id, text })
        }} />
      </li>
      return <li key={item.id}>
        <label className="space-choice">
          <Checkbox checked={item.checked} readOnly={readOnly || locked}
            aria-label={t('勾选「' + item.text + '」', 'Check “' + item.text + '”')}
            onCheckedChange={value => change(detail, { op: 'check', itemId: item.id, checked: value === true })}>
            <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
          </Checkbox>
          <span dir="auto">{item.text}</span>
        </label>
        {!readOnly && <>
          <IconButton aria-label={t('改名「' + item.text + '」', 'Rename “' + item.text + '”')}
            ref={button => {
              if (button && restoreFocus.current === item.id) {
                restoreFocus.current = undefined
                button.focus()
              }
            }} disabled={locked} focusableWhenDisabled={disabled} onClick={() => setRename({ base: detail, item })}>
            <PencilLine aria-hidden="true" />
          </IconButton>
          <IconButton aria-label={t('移除「' + item.text + '」', 'Remove “' + item.text + '”')}
            disabled={locked} data-agent-confirm={t('从共享清单移除「' + item.text + '」', 'Remove “' + item.text + '” from this space')}
            onClick={() => change(detail, { op: 'remove', itemId: item.id })}><X aria-hidden="true" /></IconButton>
        </>}
      </li>
    })}</ul>
    {!readOnly && <form className="space-add" onSubmit={event => {
      event.preventDefault()
      const text = draft.trim()
      if (!text || composing.current || full || locked) return
      const itemId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      change(detail, { op: 'add', item: { id: itemId, text, checked: false } })
      setDraft('')
      input.current?.focus()
    }}>
      <Input ref={input} value={draft} disabled={full} aria-label={add} placeholder={add} maxLength={listLimits.item}
        autoComplete="off" enterKeyHint="done" onValueChange={(value, details) => {
          if (value.length > listLimits.item) details.cancel()
          else setDraft(value)
        }} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
      <IconButton variant="primary" aria-label={t('添加到清单', 'Add to checklist')} type="submit"
        disabled={full || locked || !draft.trim()}><Plus aria-hidden="true" /></IconButton>
    </form>}
    {draft && <small>{t('未提交的条目', 'Unsubmitted item')}</small>}
    {full && !readOnly && <small role="status">{t('最多 100 项', 'Limit of 100 items')}</small>}
  </>
}
