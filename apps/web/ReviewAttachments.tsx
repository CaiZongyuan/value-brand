import { useEffect, useState } from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Button, IconButton, Modal } from '../../packages/ui/controls'
import { X } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { compressImage, fileDetails, imageFile, limits } from './attachmentFiles'
import { AttachmentMedia } from './AttachmentMedia'
import './attachments.css'

type Props = { files: File[]; cancel: () => void; confirm: (files: File[]) => void }

export function ReviewAttachments({ files, cancel, confirm }: Props) {
  const [items, setItems] = useState(() => files.map(file => ({ id: crypto.randomUUID(), file })))
  const [mode, setMode] = useState<'compressed' | 'original'>('compressed')
  const [compressed, setCompressed] = useState<Map<File, File>>()
  const photos = items.some(({ file }) => imageFile(file))
  const processing = photos && !compressed && mode === 'compressed'
  useEffect(() => {
    let active = true
    async function prepare() {
      const results = new Map<File, File>()
      for (const file of files) {
        if (!active) return
        results.set(file, await compressImage(file).catch(() => file))
      }
      if (active) setCompressed(results)
    }
    void prepare()
    return () => { active = false }
  }, [files])
  const selected = (file: File) => mode === 'compressed' ? compressed?.get(file) ?? file : file
  return (
    <Modal title={t('预览附件', 'Review attachments')} onClose={cancel}>
      <div className="vb-review-files">
        <p>{limits()}</p>
        {photos && <RadioGroup<'compressed' | 'original'> className="vb-segments" aria-label={t('图片质量', 'Image quality')}
          value={mode} onValueChange={value => value && setMode(value)}>
          <Radio value="compressed">{t('压缩图片', 'Compress images')}</Radio>
          <Radio value="original">{t('原图', 'Originals')}</Radio>
        </RadioGroup>}
        {processing && <p role="status">{t('正在压缩…', 'Compressing…')}</p>}
        {items.map(({ id, file }) => {
          const result = selected(file)
          return (
            <div key={id}>
              {(imageFile(file) || file.type.startsWith('audio/')) && (
                <AttachmentMedia blob={result} name={result.name} image={imageFile(file)} />
              )}
              <div className="vb-review-detail">
                <span>{result.name}<small>
                  {result !== file && fileDetails(file) + ' → '}
                  {fileDetails(result)}
                  {imageFile(file) && result === file && !processing && t(' · 原图', ' · Original')}
                </small></span>
                <IconButton aria-label={t('移除 ', 'Remove ') + file.name}
                  onClick={() => items.length === 1 ? cancel() : setItems(items.filter(item => item.id !== id))}>
                  <X size={16} />
                </IconButton>
              </div>
            </div>
          )
        })}
        <div className="vb-attachment-actions">
          <Button onClick={cancel}>{t('取消', 'Cancel')}</Button>
          <Button variant="primary" disabled={processing} onClick={() => confirm(items.map(item => selected(item.file)))}
            data-agent-confirm={t('上传所选附件到当前实例', 'Upload the selected files to this server')}>
            {t('上传附件', 'Upload files')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
