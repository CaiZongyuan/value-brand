import { useEffect, useState } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import type { DevicePlatform } from '../contracts/device'
import { Button, IconButton, Modal, Textarea } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import { ChevronRight, Minus, Notebook, PencilLine, Plus } from '../ui/icons'
import { FolderAccess } from './folder'
import { changeNote, readNotes, type Note } from './notes'
import './device.css'

export { DeviceApproval } from './approval'

export type DeviceAdapters = {
  readBusy?: (date?: string) => Promise<{ start: string; end: string }[]>
  readToday?: () => Promise<{ steps?: number; distanceMeters?: number; sleepMinutes?: number }>
  chooseFolder?: () => Promise<string | null>
  forgetFolder?: () => Promise<void>
  listFolder?: () => Promise<string[]>
  readFile?: (path: string) => Promise<string>
}

export type DeviceDataProps = { storageKey: string; platform: DevicePlatform; adapters: DeviceAdapters }

export function DeviceDataSettings(props: DeviceDataProps) {
  useLocale()
  return <div className="device-data" key={props.storageKey}>
    <PrivateNotes storageKey={props.storageKey} />
    {props.platform === 'desktop' && props.adapters.chooseFolder && props.adapters.forgetFolder &&
      <FolderAccess {...props} />}
  </div>
}

function PrivateNotes({ storageKey }: { storageKey: string }) {
  const [open, setOpen] = useState(false)
  const label = t('本机私有备注', 'Private notes on this device')
  return <>
    <Button className="device-entry" variant="ghost" onClick={() => setOpen(true)}
      data-agent-confirm={t('打开此账号在本机的私有备注', 'Open this account’s private notes on this device')}>
      <Notebook aria-hidden="true" />{label}<ChevronRight aria-hidden="true" />
    </Button>
    {open && <div className="device-modal" data-agent-hidden="" data-agent-secret="">
      <Modal title={label} initialFocus="content" onClose={() => setOpen(false)}>
        <NoteEditor storageKey={storageKey} />
      </Modal>
    </div>}
  </>
}

type Draft = { action: 'edit'; note?: Note; text: string } | { action: 'delete'; note: Note }

function NoteEditor({ storageKey }: { storageKey: string }) {
  const locale = useLocale()
  const [notes, setNotes] = useState<Note[]>()
  const [draft, setDraft] = useState<Draft>()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    readNotes(storageKey).then(
      list => { if (active) setNotes(list) },
      () => { if (active) setFailed(true) },
    )
    return () => { active = false }
  }, [storageKey])

  async function save() {
    if (saving || !draft) return
    setSaving(true)
    setFailed(false)
    try {
      setNotes(await changeNote(storageKey, draft.note, draft.action === 'edit' ? draft.text : undefined))
      setDraft(undefined)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return <section className="device-data" data-agent-hidden="" data-agent-secret="">
    <p className="vb-muted">{t(
      '备注只保存在此账号的这台设备上。每次分享前，你可以选择并预览要发送的内容。',
      'Notes stay on this device for this account. You choose and preview what to send each time.',
    )}</p>
    {failed && <p role="alert" className="vb-error">{t(
      '无法读取或保存备注，请重新打开并检查本机存储。',
      'Could not read or save notes. Check device storage and reopen your notes.',
    )}</p>}
    {!notes && !failed && <p role="status">{t('正在读取…', 'Reading…')}</p>}
    {draft ? <>
      {draft.action === 'edit' ? <Field>
        <FieldLabel>{draft.note ? t('编辑备注', 'Edit note') : t('新增备注', 'New note')}</FieldLabel>
        <Textarea data-agent-secret="" rows={5} autoComplete="off" spellCheck={false} disabled={saving}
          value={draft.text} onValueChange={text => setDraft({ ...draft, text })} />
      </Field> : <>
        <p>{t('从本机删除这条备注？已发送的内容仍保留在对话中。',
          'Delete this note from this device? Previously shared text stays in the conversation.')}</p>
        <p className="device-text" dir="auto">{draft.note.text}</p>
      </>}
      <div className="device-actions">
        <Button disabled={saving} onClick={() => setDraft(undefined)}>{t('取消', 'Cancel')}</Button>
        {draft.action === 'edit' ?
          <Button variant="primary" onClick={save} disabled={!draft.text.trim() || saving}>{t('保存', 'Save')}</Button> :
          <Button variant="danger" onClick={save} disabled={saving}>{t('确认删除', 'Delete note')}</Button>}
      </div>
    </> : notes && <>
      <Button onClick={() => setDraft({ action: 'edit', text: '' })}>
        <Plus aria-hidden="true" size={16} />{t('新增备注', 'New note')}
      </Button>
      {notes.map((note, index) => {
        const number = (index + 1).toLocaleString(locale)
        return <div className="device-note" key={note.id}>
          <p dir="auto" className="device-text">{note.text}</p>
          <IconButton aria-label={t('编辑备注 ', 'Edit note ') + number}
            onClick={() => setDraft({ action: 'edit', note, text: note.text })}>
            <PencilLine aria-hidden="true" />
          </IconButton>
          <IconButton aria-label={t('删除备注 ', 'Delete note ') + number}
            onClick={() => setDraft({ action: 'delete', note })}>
            <Minus aria-hidden="true" />
          </IconButton>
        </div>
      })}
    </>}
  </section>
}
