import { UserError } from '../contracts/server.ts'

export const maxBytes = 8 * 1024 * 1024
export const tooLarge = () => new UserError('每个附件最大 8 MiB。', 413)
const textFormats: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
}

export function filename(name: string) {
  const value = name.normalize('NFC').trim()
  if (!value || value.startsWith('.') || Buffer.byteLength(value) > 240
    || /[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(value)) throw new UserError('请使用简短的文件名，去掉路径和特殊字符。')
  return value
}

export function decodeText(data: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    throw new UserError('请将文本保存为 UTF-8 后重试。')
  }
}

// Skip ID3 metadata and require a complete MPEG Layer III frame, including its audio payload.
function mp3(data: Buffer) {
  let offset = 0
  if (data.toString('latin1', 0, 3) === 'ID3') {
    if (data.length < 10 || data.subarray(6, 10).some(byte => byte > 127)) return false
    offset = 10 + data.subarray(6, 10).reduce((size, byte) => size * 128 + byte, 0)
  }
  const flags = data[offset + 1]
  const version = (flags >> 3) & 3
  if (data[offset] !== 255 || (flags & 0xe6) !== 0xe2 || version === 1) return false
  const bits = data[offset + 2]
  const rates = version === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
    : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  const bitrate = rates[bits >> 4]
  const frequency = [44100, 48000, 32000][(bits >> 2) & 3] / [4, 0, 2, 1][version]
  const frame = Math.floor((version === 3 ? 144000 : 72000) * bitrate / frequency) + ((bits >> 1) & 1)
  return frame > 4 && offset + frame <= data.length
}

// MP4 and M4A share a container. Read track handlers rather than trusting the brand or file extension.
function mp4Audio(data: Buffer) {
  let audio = false
  let payload = false
  function scan(start: number, end: number, depth: number): boolean {
    for (let pos = start; pos < end;) {
      if (pos + 8 > end) return false
      let length = data.readUInt32BE(pos) || end - pos
      const type = data.toString('latin1', pos + 4, pos + 8)
      const body = pos + (length === 1 ? 16 : 8)
      if (body > end) return false
      if (length === 1) length = Number(data.readBigUInt64BE(pos + 8))
      const next = pos + length
      if (next < body || next > end) return false
      if (type === ['moov', 'trak', 'mdia'][depth] && !scan(body, next, depth + 1)) return false
      if (depth === 0 && type === 'mdat' && next > body) payload = true
      if (depth === 3 && type === 'hdlr' && next >= body + 12) {
        const handler = data.toString('latin1', body + 8, body + 12)
        if (handler === 'vide') return false
        if (handler === 'soun') audio = true
      }
      pos = next
    }
    return true
  }
  return scan(0, data.length, 0) && audio && payload
}

function wave(data: Buffer) {
  let format = false
  for (let pos = 12; pos + 8 <= data.length;) {
    const length = data.readUInt32LE(pos + 4)
    const type = data.toString('latin1', pos, pos + 4)
    pos += 8
    if (type === 'data') return format && length > 0 && pos < data.length && (length === 0xffffffff || pos + length <= data.length)
    if (pos + length > data.length) return false
    if (type === 'fmt ' && length >= 16) format = data.readUInt16LE(pos + 2) > 0 && data.readUInt32LE(pos + 4) > 0
    pos += length + (length % 2)
  }
  return false
}

export function detectType(name: string, data: Buffer) {
  const extension = name.split('.').pop()!.toLowerCase()
  if (Object.hasOwn(textFormats, extension) && !data.includes(0)) {
    decodeText(data)
    return textFormats[extension]
  }
  const header = data.toString('latin1', 0, 12)
  if (extension === 'pdf' && header.startsWith('%PDF-')) return 'application/pdf'
  if (extension === 'png' && header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (['jpg', 'jpeg'].includes(extension) && header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (extension === 'gif' && /^GIF8[79]a/.test(header)) return 'image/gif'
  if (extension === 'webp' && /^RIFF[\s\S]{4}WEBP/.test(header)) return 'image/webp'
  if (extension === 'wav' && /^RIFF[\s\S]{4}WAVE/.test(header) && wave(data)) return 'audio/wav'
  if (extension === 'mp3' && mp3(data)) return 'audio/mpeg'
  if (['m4a', 'mp4'].includes(extension) && header.slice(4, 8) === 'ftyp' && mp4Audio(data)) return 'audio/mp4'
  if (extension === 'ogg' && header.startsWith('OggS\x00') && (data[5] & 2) && data[26]) {
    const firstPacket = 27 + data[26]
    if (/^(OpusHead|\x01vorbis)/.test(data.toString('latin1', firstPacket, firstPacket + 8))
      && firstPacket + 19 <= data.length) return 'audio/ogg'
  }
  if (extension === 'webm' && header.startsWith('\x1a\x45\xdf\xa3')) {
    const tracks = data.toString('latin1', 0, 65536).split('\x1f\x43\xb6\x75', 1)[0]
    if (tracks.includes('webm') && tracks.includes('\x83\x81\x02') && /A_(OPUS|VORBIS)/.test(tracks)
      && !tracks.includes('\x83\x81\x01')) return 'audio/webm'
  }
  throw new UserError('请核对内容和扩展名。支持 TXT、MD、CSV、JSON、PDF、PNG、JPEG、GIF、WebP 和 WebM、OGG、M4A、MP4、MP3、WAV 音频。', 415)
}
