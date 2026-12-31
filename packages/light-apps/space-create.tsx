"use client"

import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { useState } from 'react'
import { jsonPost, type Api } from '../contracts/index.ts'
import { useDirectoryBack } from '../directory/Confirm.tsx'
import { Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, Modal } from '../ui/controls.tsx'
import { getLocale, t, useLocale } from '../ui/i18n.ts'
import { Check, ChevronDown, Server } from '../ui/icons.tsx'
import { problem, spacesPath, useSessionKey, useSpaceWrite, type Detail } from './space-shared.tsx'
import type { LocalList } from './store.ts'
import type { Widget, WidgetState } from './widgets/types.ts'

type CreateProps = {
  api: Api
  server: string
  source: LocalList | Widget
  onCreated: (id: string) => void
  onClose: () => void
}

export function CreateSpace(props: CreateProps) {
  const { source, server, api } = props
  const key = JSON.stringify([useSessionKey(api), server, 'items' in source, source.id, source.revision])
  return <Preview key={key} {...props} />
}

const privateFields = new Set([
  'privateDraft', 'draft', 'grants', 'permissions', 'authorization', 'credentials', 'password', 'token',
  'accessToken', 'refreshToken', 'apiKey', 'clientSecret', 'developmentHistory',
].map(key => key.toLowerCase()))

function snapshot(source: LocalList | Widget) {
  if ('items' in source) return {
    title: source.title,
    items: source.items.map(({ text, checked }) => ({ id: crypto.randomUUID(), text, checked })),
  }
  const published = source.versions.reduce<Widget['versions'][number] | undefined>((current, next) =>
    !current || next.version > current.version ? next : current, undefined)
  if (!published) return
  let excluded = false
  const json = JSON.stringify(source.state, (key, value) => {
    if (!privateFields.has(key.replace(/[-_]/g, '').toLowerCase())) return value
    excluded = true
    return undefined
  })
  return { title: published.title, html: published.html, state: JSON.parse(json) as WidgetState, excluded }
}

function Preview({ api, server, source, onCreated, onClose }: CreateProps) {
  useLocale()
  const write = useSpaceWrite(api)
  const [includeState, setIncludeState] = useState(false)
  const [preview] = useState(() => snapshot(source))
  const items = preview?.items ?? []
  const [selected, setSelected] = useState(() => new Set(items.map(item => item.id)))
  useDirectoryBack(true, () => { if (!write.busy) onClose() })
  if (!preview) return <Modal title={t('创建数据空间', 'Create a space')} onClose={onClose}>
    <p role="alert">{t('请先发布一个版本。', 'Publish a version first.')}</p>
  </Modal>
  const { title, html, state } = preview
  const published = html !== undefined
  const count = selected.size.toLocaleString(getLocale())
  const description = published
    ? t('将标题和当前发布版 HTML 上传到实例。', 'Upload the title and published HTML to the server.')
    : t('将标题、所选条目和勾选进度复制到实例。本机清单与空间副本各自保存。',
      'Copy the title, selected items and their progress to the server. Your local checklist stays separate.')
  const scope = published
    ? includeState ? t('发布版 HTML 和当前数据', 'published HTML and current data') : t('发布版 HTML', 'published HTML')
    : t(count + ' 项及进度', count + ' items and their progress')

  function create() {
    const body = published
      ? { kind: 'widget', title, html, state: includeState ? state : {} }
      : { kind: 'list', title, state: { items: items.filter(item => selected.has(item.id)) } }
    return write.send<Detail>(spacesPath, jsonPost(write.identified(body)), result => onCreated(result.id))
  }

  return <Dialog open dismissible={!write.busy} onOpenChange={(open, details) => {
    if (write.busy) details.cancel()
    else if (!open) onClose()
  }}>
    <DialogBackdrop className="vb-overlay" />
    <DialogContent className="vb-modal space-preview">
      <div className="vb-modal-title"><DialogTitle>{t('创建数据空间', 'Create a space')}</DialogTitle></div>
      <div className="vb-modal-body">
        <strong dir="auto">{title}</strong>
        <div className="space-line space-server"><Server size={16} aria-hidden="true" /><bdi>{server}</bdi></div>
        <DialogDescription>{description}{t('创建后只有你能访问，受邀者接受邀请后才能加入。',
          ' Only you will have access until someone accepts your invitation.')}</DialogDescription>
        {published ? <>
          <Collapsible>
            <CollapsibleTrigger data-ui-button="outline">{t('查看发布版源码', 'View published source')}<ChevronDown aria-hidden="true" /></CollapsibleTrigger>
            <CollapsiblePanel><pre tabIndex={0} data-agent-hidden>{html}</pre></CollapsiblePanel>
          </Collapsible>
          <label className="space-choice">
            <Checkbox checked={includeState} disabled={write.busy} aria-label={t('发送当前数据', 'Include current data')}
              onCheckedChange={value => { setIncludeState(value === true); write.clear() }}>
              <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
            </Checkbox>
            {t('发送当前数据', 'Include current data')}
          </label>
          <small>{includeState ? t('将上传以下数据', 'Data to upload')
            : t('空间将从空数据开始。可在下方核对本机数据。', 'The space starts empty. Review your local data below.')}</small>
          {preview.excluded && <small>{t('预览已排除本机私有字段。', 'Local private fields were excluded from this preview.')}</small>}
          <pre tabIndex={0} data-agent-hidden>{JSON.stringify(state, null, 2)}</pre>
        </> : <>
          <div className="space-line space-between">
            <small role="status">{t('已选 ' + count + ' 项', count + ' selected')}</small>
            {!!items.length && <Button variant="ghost" disabled={write.busy} onClick={() => {
              setSelected(selected.size === items.length ? new Set() : new Set(items.map(item => item.id)))
              write.clear()
            }}>{selected.size === items.length ? t('取消全选', 'Deselect all') : t('全选', 'Select all')}</Button>}
          </div>
          <ul className="space-items">{items.map((item, index) => <li key={item.id}>
            <label className="space-choice">
              <Checkbox disabled={write.busy} checked={selected.has(item.id)}
                aria-label={t('复制第 ', 'Copy item ') + (index + 1) + ' · ' + item.text}
                onCheckedChange={value => {
                  const next = new Set(selected)
                  if (value) next.add(item.id)
                  else next.delete(item.id)
                  setSelected(next)
                  write.clear()
                }}><CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator></Checkbox>
              <span dir="auto">{item.text}</span>
              {item.checked && <small>{t('已完成', 'Done')}</small>}
            </label>
          </li>)}</ul>
        </>}
      </div>
      {write.error !== undefined && <p className="vb-error" role="alert">{problem(write.error)}</p>}
      <div className="vb-actions">
        <DialogClose data-ui-button="outline" disabled={write.busy}>{t('取消', 'Cancel')}</DialogClose>
        <Button variant="primary" disabled={write.busy} onClick={create}
          data-agent-confirm={t('将「' + title + '」的' + scope + '上传到 ' + server + ' 并创建空间',
            'Upload ' + scope + ' for “' + title + '” to ' + server + ' and create a space')}>
          {write.busy ? t('正在创建…', 'Creating…') : t('确认创建', 'Create space')}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
}
