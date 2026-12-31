import { useEffect, useRef, useState } from 'react'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { RadioGroup, Radio } from '@ui-sdk/react/radio'
import { jsonPost, type Api } from '../../packages/contracts'
import { HttpError } from '../../packages/client-runtime'
import { openList, saveList, type LocalList } from '../../packages/light-apps/store'
import { Button, Input, Modal } from '../../packages/ui/controls'
import { Check, Copy } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { errorMessage } from './ui'
import { sharedListId, shareUrl, type ShareInstance } from '../../packages/light-apps/links'
import './app-shares.css'

const path = '/api/light-apps/shares'
type Link = { id: string; kind: 'template' | 'snapshot'; title: string; expiresAt: number }
type Shared = Link & { items: { text: string; checked: boolean }[] }
export type ShareTarget = { list: LocalList } | { link: string } | { manage: true }
type Props = ShareInstance & { scope: string; api: Api; target: ShareTarget; close: () => void }

function typeLabel(kind: Link['kind']) {
  return kind === 'template' ? t('清单模板', 'Template') : t('进度快照', 'Snapshot')
}

function describeError(error: unknown) {
  if (error instanceof HttpError && (error.status === 410 || error.status === 404)) {
    return t('链接已撤回、已过期或不存在。', 'This link was revoked, expired or could not be found.')
  }
  return errorMessage(error)
}

function LinkRow({ link, url, onRevoke }: { link: Link; url: string; onRevoke?: () => Promise<void> }) {
  const [copy, setCopy] = useState<'copied' | 'manual'>()
  const [confirm, ask] = useState(false)
  const expires = new Date(link.expiresAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url)
      setCopy('copied')
    } catch { setCopy('manual') }
  }
  return <div className="vb-share-row">
    <strong dir="auto">{link.title}</strong>
    <small>{typeLabel(link.kind)} · {t('到期时间 ', 'Expires ')}{expires}</small>
    {(!onRevoke || copy === 'manual') && <Input aria-label={t('分享链接', 'Share link')} readOnly value={url}
      onFocus={event => event.currentTarget.select()} />}
    {copy === 'manual' && <small role="status">{t('请选择链接手动复制。', 'Select the link to copy it manually.')}</small>}
    <div className="vb-actions">
      {onRevoke && (confirm ? <>
        <Button variant="ghost" onClick={() => ask(false)}>{t('取消', 'Cancel')}</Button>
        <Button variant="danger" onClick={onRevoke} data-agent-confirm={t('停止此链接的访问', 'Disable access through this link')}>
          {t('确认撤回', 'Confirm revoke')}
        </Button>
      </> : <Button variant="ghost" onClick={() => ask(true)}>{t('撤回', 'Revoke')}</Button>)}
      {!confirm && <Button variant={onRevoke ? 'outline' : 'primary'} onClick={copyLink}>
        {copy === 'copied' ? <><Check />{t('已复制', 'Copied')}</> : <><Copy />{t('复制链接', 'Copy link')}</>}
      </Button>}
    </div>
  </div>
}

function Publish({ list, host }: { list: LocalList; host: Props }) {
  const [kind, setKind] = useState<Link['kind']>('template')
  const [excluded, setExcluded] = useState(new Set<string>())
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState<Link>()
  const [error, setError] = useState('')
  const requestId = useRef<string | undefined>(undefined)
  const selection = list.items.filter(item => !excluded.has(item.id))
  if (created) return <LinkRow url={shareUrl(host, created.id)} link={created} />
  async function publish() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      requestId.current ??= crypto.randomUUID()
      const items = selection.map(({ text, checked }) => ({ text, checked: kind === 'snapshot' && checked }))
      setCreated(await host.api<Link>(path, jsonPost({ requestId: requestId.current, kind, title: list.title, items })))
    } catch (reason) { setError(describeError(reason)) }
    finally { setBusy(false) }
  }
  return <div className="vb-share-body">
    <RadioGroup<Link['kind']> className="vb-segments" value={kind} disabled={busy}
      aria-label={t('分享方式', 'Share as')} onValueChange={value => {
        if (!value) return
        requestId.current = undefined
        setKind(value)
      }}>
      <Radio value="template">{typeLabel('template')}</Radio>
      <Radio value="snapshot">{typeLabel('snapshot')}</Radio>
    </RadioGroup>
    <p>{kind === 'template' ? t('对方可保存一份独立清单，所有项目从未勾选开始。', 'Recipients can save an independent copy with all items unchecked.')
      : t('对方只能查看此刻的勾选进度。', 'Recipients will see a read-only copy of the current progress.')}</p>
    <strong dir="auto">{list.title}</strong>
    <ul>{list.items.map((item, index) => <li key={item.id}><label>
      <Checkbox disabled={busy} checked={!excluded.has(item.id)} aria-label={t('包含第 ', 'Include item ') + (index + 1) + ' · ' + item.text}
        onCheckedChange={include => {
          requestId.current = undefined
          const next = new Set(excluded)
          if (include) next.delete(item.id)
          else next.add(item.id)
          setExcluded(next)
        }}><CheckboxIndicator><Check size={14} /></CheckboxIndicator></Checkbox>
      <span dir="auto">{item.text}</span>
      {kind === 'snapshot' && item.checked && <small>{t('已完成', 'Done')}</small>}
    </label></li>)}</ul>
    <small>{t('将标题和所选内容上传到 ', 'Upload the title and selected items to ')}<bdi>{host.server}</bdi>
      {t('。7 天内，持有链接且已登录该实例的人可访问。', '. Anyone signed in there with the link can access it for 7 days.')}</small>
    {error && <p role="alert" className="vb-error">{error}</p>}
    <Button variant="primary" disabled={busy || !selection.length} onClick={publish}
      data-agent-confirm={t('将所选清单内容上传并生成分享链接', 'Upload the selected list items and generate a share link')}>
      {busy ? t('正在生成…', 'Sharing…') : t('生成分享链接', 'Create share link') + ' · ' + selection.length}
    </Button>
  </div>
}

function Receive({ host, id }: { host: Props; id: string }) {
  const [data, setData] = useState<Shared>()
  const [error, setError] = useState('')
  const [installed, setInstalled] = useState(false)
  const [retry, reload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    host.api<Shared>(path + '/' + id, { signal: controller.signal, cache: 'no-store' }).then(value => {
      if (!controller.signal.aborted) setData(value)
    }).catch(reason => { if (!controller.signal.aborted) setError(describeError(reason)) })
    return () => controller.abort()
  }, [host.api, id, retry])
  async function install() {
    try {
      setError('')
      const current = await host.api<Shared>(path + '/' + id, { cache: 'no-store' })
      if (current.kind !== 'template') throw new Error(t('无法安装此内容。', 'This content cannot be installed.'))
      const value = await openList(host.scope, 'install:' + id, { title: current.title, items: current.items.map(item => item.text) })
      if (!value) throw new Error(t('无法保存到本机。', 'Could not save on this device.'))
      if (!value.saved) await saveList(host.scope, { ...value, saved: true })
      setInstalled(true)
    } catch (reason) { setError(describeError(reason)) }
  }
  return <div className="vb-share-body">
    {data ? <>
      <small>{typeLabel(data.kind)} · <bdi>{host.server}</bdi></small>
      <strong dir="auto">{data.title}</strong>
      <ul>{data.items.map((item, i) => <li key={i + '-' + item.text}>
        <span>{data.kind === 'snapshot' && (item.checked ? '☑ ' : '☐ ')}{item.text}</span>
      </li>)}</ul>
      {data.kind === 'template' && (installed ? <p role="status">{t('已保存到本机应用。', 'Saved to your apps on this device.')}</p>
        : <Button variant="primary" onClick={install}>{t('保存为本机清单', 'Save a local copy')}</Button>)}
    </> : !error && <p role="status">{t('正在获取…', 'Loading…')}</p>}
    {error && <p className="vb-error" role="alert">{error}</p>}
    {!data && error && <Button onClick={() => reload(n => n + 1)}>{t('重试', 'Retry')}</Button>}
  </div>
}

function SharedLinks({ host }: { host: Props }) {
  const [links, setLinks] = useState<Link[]>()
  const [input, setInput] = useState('')
  const [opened, setOpened] = useState('')
  const [error, setError] = useState('')
  const id = sharedListId(input, host)
  useEffect(() => {
    const controller = new AbortController()
    host.api<Link[]>(path, { signal: controller.signal, cache: 'no-store' }).then(value => {
      if (!controller.signal.aborted) setLinks(value)
    }).catch(reason => { if (!controller.signal.aborted) setError(describeError(reason)) })
    return () => controller.abort()
  }, [host.api])
  async function revoke(id: string) {
    try {
      await host.api(path + '/' + id, { method: 'DELETE' })
      setLinks(old => old?.filter(entry => entry.id !== id))
      setError('')
    } catch (reason) { setError(describeError(reason)) }
  }
  if (opened) return <Receive host={host} id={opened} />
  return <div className="vb-share-body">
    <form onSubmit={event => { event.preventDefault(); if (id) setOpened(id) }}>
      <Input aria-label={t('收到的链接', 'Received link')} value={input} onValueChange={setInput}
        placeholder={t('粘贴清单链接', 'Paste a list link')} autoComplete="off" />
      <Button type="submit" disabled={!id}>{t('打开', 'Open')}</Button>
    </form>
    {input && !id && <small>{t('请使用当前实例的清单链接。', 'Use a list link from this server.')}</small>}
    {error && <p role="alert" className="vb-error">{error}</p>}
    <strong>{t('我分享的清单', 'Lists I shared')}</strong>
    {!links && !error && <p role="status">{t('正在获取…', 'Loading…')}</p>}
    {links?.length === 0 && <small>{t('暂无有效链接', 'No active links')}</small>}
    {links?.map(link => <LinkRow key={link.id} link={link} url={shareUrl(host, link.id)} onRevoke={() => revoke(link.id)} />)}
  </div>
}

export function AppShares(props: Props) {
  const { target, close } = props
  return <Modal title={'list' in target ? t('分享清单', 'Share list') : t('清单链接', 'List links')} onClose={close}>
    {'list' in target ? <Publish list={target.list} host={props} /> : 'link' in target ? <Receive host={props} id={target.link} />
      : <SharedLinks host={props} />}
  </Modal>
}
