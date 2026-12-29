import type { Attachment } from '../../packages/contracts'
import { getLocale, t } from '../../packages/ui/i18n'

export const fileLimit = 6
export const byteLimit = 8 * 1024 * 1024
export const fileTypes = '.txt,.md,.csv,.json,.pdf,.png,.jpg,.jpeg,.gif,.webp,.webm,.ogg,.m4a,.mp4,.mp3,.wav'

export function limits() {
  return t('每条最多 6 个附件，每个 1 字节至 8 MiB', 'Up to 6 files per message, 1 byte to 8 MiB each')
}

export function fileDetails(file: File | Attachment) {
  const format = file.name.split('.').pop()?.toUpperCase() || ''
  if (!Number.isFinite(file.size)) return format
  const size = file.size < 1024 ? file.size + ' B'
    : file.size < 1024 ** 2 ? (file.size / 1024).toLocaleString(getLocale(), { maximumFractionDigits: 1 }) + ' KiB'
    : (file.size / 1024 ** 2).toLocaleString(getLocale(), { maximumFractionDigits: 2 }) + ' MiB'
  return format + ' · ' + size
}

export function exceedsLimits(files: Attachment[]) {
  return files.length > fileLimit || files.some(file => file.size > byteLimit || file.size === 0)
}

export function imageFile(file: File) {
  return /[.](png|jpe?g|gif|webp)$/i.test(file.name)
}

export async function compressImage(file: File) {
  if (!/[.](png|jpe?g)$/i.test(file.name) || typeof createImageBitmap !== 'function') return file
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(scale * bitmap.width))
    canvas.height = Math.max(1, Math.round(scale * bitmap.height))
    const context = canvas.getContext('2d')
    if (!context) return file
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const type = /[.]png$/i.test(file.name) ? 'image/webp' : 'image/jpeg'
    const result = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.84))
    if (!result?.size || result.size >= file.size || result.type !== type) return file
    const name = type === 'image/webp' ? file.name.replace(/[.]png$/i, '.webp') : file.name
    return new File([result], name, { type })
  } finally {
    bitmap.close()
  }
}
