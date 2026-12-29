import { useEffect, useState } from 'react'
import { t } from '../../packages/ui/i18n'

function stopOnClose(player: HTMLAudioElement | null) {
  if (!player) return
  return () => {
    if (!player.paused) player.pause()
    player.removeAttribute('src')
  }
}

type Props = { blob: Blob; name: string; image: boolean; autoPlay?: boolean }

export function AttachmentMedia({ blob, name, image, autoPlay }: Props) {
  const [src, setSrc] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const url = URL.createObjectURL(blob)
    setSrc(url)
    setFailed(false)
    return () => URL.revokeObjectURL(url)
  }, [blob])
  if (failed) return <p role="alert">{t('此设备无法预览该文件', 'This device cannot preview this file.')}</p>
  if (!src) return null
  return image ? <img className="vb-attachment-image" src={src} alt={name} onError={() => setFailed(true)} />
    : <audio ref={stopOnClose} className="vb-attachment-audio" controls controlsList="nodownload" autoPlay={autoPlay}
        src={src} aria-label={name} onError={() => setFailed(true)} />
}
