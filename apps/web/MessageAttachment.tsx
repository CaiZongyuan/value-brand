import { useEffect, useEffectEvent, useState } from 'react'
import type { createClient } from '../../packages/client-runtime'
import type { Attachment } from '../../packages/contracts'
import { Button, IconButton, Modal } from '../../packages/ui/controls'
import { Download, Eye, FileText, Headphones } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { checkAttachment, readAttachment } from './attachmentCache'
import { fileDetails } from './attachmentFiles'
import { AttachmentMedia } from './AttachmentMedia'
import { VoiceTranscript } from './VoiceTranscript'
import './attachments.css'

type Props = {
  scope: string
  file: Attachment
  request: ReturnType<typeof createClient>['request']
  download: (path: string, name: string) => Promise<void>
  onError: (reason: unknown) => void
}

export function MessageAttachment({ scope, file, request, download, onError }: Props) {
  const path = '/api/files/' + encodeURIComponent(file.id)
  const [previewing, setPreviewing] = useState<Pick<Props, 'scope' | 'request'> & { path: string; content?: Blob }>()
  const open = previewing?.scope === scope && previewing.request === request && previewing.path === path
  const content = previewing?.content
  const image = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mime)
  const audio = file.mime?.startsWith('audio/')
  const label = t('下载 ', 'Download ') + file.name
  const preview = (image ? t('预览 ', 'Preview ') : t('播放 ', 'Play ')) + file.name
  function close() {
    setPreviewing(undefined)
  }
  function fail(error: unknown) {
    close()
    onError(error)
  }
  async function verify(signal: AbortSignal) {
    if (signal.aborted) return false
    try {
      await checkAttachment(scope, path, request, signal)
      return !signal.aborted
    } catch (error) {
      if (!signal.aborted) fail(error)
      return false
    }
  }
  const onFailure = useEffectEvent(fail)
  useEffect(() => {
    if (!open) {
      if (previewing) close()
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let nextCheck: ReturnType<typeof setTimeout>
    async function refresh(initial = false) {
      try {
        if (initial) {
          const blob = await readAttachment(scope, path, request, signal)
          if (signal.aborted) return
          setPreviewing(current => current && current === previewing ? { ...current, content: blob } : current)
        } else {
          await checkAttachment(scope, path, request, signal)
        }
        if (!signal.aborted) nextCheck = setTimeout(refresh, 15000)
      } catch (error) {
        if (!signal.aborted) onFailure(error)
      }
    }
    function dismiss() {
      controller.abort()
      close()
    }
    window.addEventListener('offline', dismiss)
    window.addEventListener('pagehide', dismiss)
    document.addEventListener('visibilitychange', dismiss)
    void refresh(true)
    return () => {
      window.removeEventListener('offline', dismiss)
      window.removeEventListener('pagehide', dismiss)
      document.removeEventListener('visibilitychange', dismiss)
      controller.abort()
      clearTimeout(nextCheck)
    }
  }, [open, path, request, scope])
  const details = <span>{file.name}<small>{fileDetails(file)}</small></span>
  const save = () => download(path, file.name)
  if (!image && !audio) return (
    <Button className="vb-file" variant="ghost" aria-label={label} onClick={save}>
      <FileText size={16} />{details}<Download size={16} />
    </Button>
  )
  return (
    <div className="vb-media-file">
      <Button className="vb-file" variant="ghost" aria-haspopup="dialog" aria-label={preview}
        onClick={() => setPreviewing({ scope, request, path })}>
        {image ? <Eye /> : <Headphones />}{details}
      </Button>
      <IconButton aria-label={label} onClick={save}><Download size={16} /></IconButton>
      {open && <Modal title={file.name} onClose={close} wide={image}>
        {content ? <AttachmentMedia blob={content} name={file.name} image={image} autoPlay />
          : <p role="status">{t('正在加载附件…', 'Loading attachment…')}</p>}
        {content && audio && <VoiceTranscript blob={content} mime={file.mime} verify={verify} />}
      </Modal>}
    </div>
  )
}
