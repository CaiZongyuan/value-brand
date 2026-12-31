import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Checkbox, CheckboxGroup, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import type { DeviceCall, DeviceJob, DeviceOutcome } from '../contracts/device'
import { mcpConnection, subscribeMcp } from '../device-client/external'
import { Button, Modal } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import { Check, Eye } from '../ui/icons'
import { currentFolder, FolderAccess, useFolder } from './folder'
import type { DeviceDataProps } from './index'
import { readNotes } from './notes'
import { preview, requestFor, type Reading } from './request'

type ApprovalProps = DeviceDataProps & {
  job: DeviceJob
  call: DeviceCall
  resolve: (result: DeviceOutcome) => void
}

export function DeviceApproval(props: ApprovalProps) {
  const { storageKey, platform, job, call } = props
  const identity = [storageKey, platform, job.runId, job.lease, job.deviceId, job.prompt, call.id, call.name, call.args, call.completed]
  return <Approval key={JSON.stringify(identity)} {...props} />
}

function Approval(props: ApprovalProps) {
  useLocale()
  const { job, call, storageKey, resolve } = props
  const request = requestFor(call, props)
  const { folder, failed: folderFailed } = useFolder(storageKey)
  const canRead = request && (!request.folder || (folder && !folderFailed))
  const readingFolder = useRef<typeof folder>(undefined)
  const mounted = useRef(false)
  const operation = useRef<AbortController | null>(null)
  const settled = useRef(false)
  const [closed, setClosed] = useState(false)
  const [reading, setReading] = useState<Reading>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<string[]>([])

  const finish = useCallback((result: DeviceOutcome) => {
    if (settled.current || !mounted.current) return
    settled.current = true
    operation.current?.abort()
    setClosed(true)
    resolve(result)
  }, [resolve])
  const cancel = useCallback(() => {
    finish({ error: true, text: t('本次设备访问已取消。', 'Device access was cancelled.') })
  }, [finish])

  useLayoutEffect(() => {
    mounted.current = true
    const initial = mcpConnection(storageKey)
    const unsubscribe = subscribeMcp(() => {
      if (call.name.startsWith('mcp_') && initial !== mcpConnection(storageKey)) cancel()
    })
    function onVisibility() {
      if (document.hidden) cancel()
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    document.addEventListener('pause', cancel)
    window.addEventListener('pagehide', cancel)
    return () => {
      mounted.current = false
      unsubscribe()
      operation.current?.abort()
      document.removeEventListener('visibilitychange', onVisibility)
      document.removeEventListener('pause', cancel)
      window.removeEventListener('pagehide', cancel)
    }
  }, [cancel, call.name, storageKey])

  useLayoutEffect(() => {
    if (readingFolder.current && readingFolder.current !== folder) cancel()
    if ((pending || reading) && !canRead) cancel()
  }, [folder, pending, reading, canRead, cancel])

  function active() {
    if (!mounted.current || settled.current) return false
    if (document.hidden || (readingFolder.current && currentFolder(storageKey) !== readingFolder.current)) {
      cancel()
      return false
    }
    return true
  }

  async function read() {
    if (!canRead || !active() || pending || operation.current) return
    if (request.folder) {
      if (!folder || currentFolder(storageKey) !== folder) return
      readingFolder.current = folder
    }
    setPending(true)
    setFailed(false)
    const controller = new AbortController()
    operation.current = controller
    try {
      const data = await request.read(controller.signal)
      if (!controller.signal.aborted && active()) setReading(data)
    } catch (error) {
      if (!active()) return
      const code = (error as { code?: string })?.code
      if (code === 'SESSION_CHANGED' || code === 'READ_INTERRUPTED') cancel()
      else if (call.name === 'health_today' && code === 'NO_DATA') setReading({ kind: 'health', health: {} })
      else setFailed(true)
    } finally {
      operation.current = null
      if (active()) setPending(false)
    }
  }

  if (closed) return null
  const result = request && reading && preview(reading, selected)
  const text = result?.text ?? ''
  const attachment = reading?.kind === 'generated'
  const output = attachment ? reading.content : text
  const tooLong = new TextEncoder().encode(output).byteLength > 12 * 1024
  const choose = t('选择要分享的内容', 'Choose what to share')
  const readLabel = request?.action ?? t('允许本次读取', 'Allow once')
  const sendLabel = attachment ? t('保存为对话附件', 'Save to chat') : t('确认发送', 'Confirm and send')

  async function send() {
    if (!active() || !text || tooLong || pending) return
    if (reading?.kind === 'notes') {
      setPending(true)
      try {
        const latest = await readNotes(storageKey)
        const chosen = reading.notes.filter(note => selected.includes(note.id))
        if (!chosen.every(note => latest.some(entry => entry.id === note.id && entry.text === note.text))) {
          throw new Error('Notes changed')
        }
      } catch {
        if (active()) {
          setReading(undefined)
          setSelected([])
          setFailed(true)
          setPending(false)
        }
        return
      }
    }
    if (active()) finish({ text: output })
  }

  return <div className="device-modal" data-agent-hidden="" data-agent-secret="">
    <Modal initialFocus="content" title={request?.title ?? t('设备访问请求', 'Device access request')} onClose={cancel}>
      <div className="device-data" data-agent-hidden="" data-agent-secret="">
        <div>
          <h3>{t('原始请求', 'Original request')}</h3>
          <p className="device-text device-prompt" dir="auto" tabIndex={0}>{job.prompt}</p>
        </div>
        {!request && <p role="alert" className="vb-error">{t('请求无效或本机不支持此操作。',
          'This request is invalid or unsupported on this device.')}</p>}
        {request && <>
          <p className="device-text">{request.detail}</p>
          {request.folder && <FolderAccess {...props} />}
          {!reading && <p className="vb-muted">{t('先在本机预览，再决定是否发送结果。',
            'Preview on this device before sharing the result.')}</p>}
          {pending && <p role="status">{t('正在处理…', 'Working…')}</p>}
          {failed && <p role="alert" className="vb-error">{t('读取失败或数据已更改，请检查权限后重试。',
            'The read failed or the data changed. Check access and try again.')}</p>}
          {result && result.choices.length > 0 && <div>
            <h3>{choose}</h3>
            <CheckboxGroup className="device-choices" aria-label={choose} disabled={pending}
              value={selected} onValueChange={setSelected}>
              {result.choices.map(item => <label key={item.id}>
                <Checkbox value={item.id} aria-label={item.label ?? item.text}>
                  <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
                </Checkbox>
                <span dir="auto">{item.text}</span>
              </label>)}
            </CheckboxGroup>
          </div>}
          {result && !result.choices.length && !text && <p role="status">{result.empty}</p>}
          {text && <section className="device-preview">
            <h3><Eye size={16} aria-hidden="true" />{t('发送预览', 'Preview')}</h3>
            <p className="device-text" dir="auto" tabIndex={0}>{text}</p>
          </section>}
          {tooLong ? <p className="vb-error" role="alert">{t('内容超过 12 KiB，请减少选择或取消本次请求。',
            'Over 12 KiB. Select less or cancel this request.')}</p> :
            attachment ? <p>{t('确认后将文件保存到当前实例，并把下载链接交给助手。',
              'Save the file on this server and share its download link with the assistant.')}</p> :
            text && <p>{t('确认后，以上内容将发送给 Server 和模型，用于本次请求。',
              'Confirm to send this preview to the Server and model for this request.')}</p>}
        </>}
        <div className="device-actions">
          <Button onClick={cancel}>{t('拒绝', 'Decline')}</Button>
          {canRead && !reading &&
            <Button variant="primary" disabled={pending} onClick={read} data-agent-confirm={readLabel}>{readLabel}</Button>}
          {text && <Button variant="primary" disabled={tooLong || pending} onClick={send}
            data-agent-confirm={sendLabel}>{sendLabel}</Button>}
        </div>
      </div>
    </Modal>
  </div>
}
