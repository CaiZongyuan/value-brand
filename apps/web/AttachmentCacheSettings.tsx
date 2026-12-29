import { useEffect, useState } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { cacheCapacity, cachedBytes, clearAttachments } from './attachmentCache'
import './attachments.css'

export function AttachmentCacheSettings({ scope }: { scope: string }) {
  const [bytes, setBytes] = useState<number>()
  const [failed, setFailed] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    cachedBytes(scope).then(value => {
      if (active) setBytes(value)
    }, () => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [scope, revision])
  async function clear() {
    setBytes(undefined)
    try {
      await clearAttachments(scope)
      refresh(value => value + 1)
    } catch {
      setFailed(true)
    }
  }
  const capacity = cacheCapacity / 1024 / 1024 + ' MiB'
  return (
    <section className="vb-attachment-cache">
      <div>
        <h3>{t('本机附件缓存', 'Attachment cache on this device')}</h3>
        <p role="status">{failed ? t('无法访问缓存', 'Cache unavailable')
          : bytes === undefined ? t('正在计算…', 'Calculating…')
          : bytes.toLocaleString(getLocale()) + t(' 字节', ' bytes') + ' · ' + t('上限 ', 'Limit ') + capacity}</p>
      </div>
      {failed ? <Button onClick={() => refresh(value => value + 1)}>{t('重试', 'Retry')}</Button> : (
        <AlertDialog>
          <AlertDialogTrigger data-ui-button="outline" disabled={!bytes}>{t('清理缓存', 'Clear cache')}</AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent className="vb-cache-question">
            <AlertDialogTitle>{t('清理本机附件缓存？', 'Clear cached attachments?')}</AlertDialogTitle>
            <AlertDialogDescription>{t(
              '只清理当前实例和账号的附件副本。消息、草稿、待发内容、私人记录和已保存的文件都会保留。',
              'This removes local copies for this account and server. Messages, drafts, pending sends, personal records and saved files are kept.',
            )}</AlertDialogDescription>
            <div className="vb-attachment-actions">
              <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
              <AlertDialogClose data-ui-button="danger" value="confirm" onClick={clear}
                data-agent-confirm={t('清理当前账号的本机附件缓存', 'Remove cached attachments for this account')}>
                {t('确认清理', 'Confirm removal')}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  )
}
