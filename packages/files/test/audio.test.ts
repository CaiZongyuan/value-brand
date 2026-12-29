import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fixture, run } from './app.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => {
  vi.stubEnv('FILE_STORAGE', 'local')
  f = fixture()
})
afterEach(() => {
  f.close()
  vi.unstubAllEnvs()
})

function box(type: string, data: Buffer) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length + 8)
  header.write(type, 4)
  return Buffer.concat([header, data])
}

function mp4(handler: string) {
  const track = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(handler)]))
  return Buffer.concat([
    box('ftyp', Buffer.from('mp42')), box('moov', box('trak', box('mdia', track))), box('mdat', Buffer.alloc(16)),
  ])
}

const formats = [
  ['wav', 'audio/wav', Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex')],
  ['mp3', 'audio/mpeg', Buffer.concat([Buffer.from('fffb9000', 'hex'), Buffer.alloc(413)])],
  ['webm', 'audio/webm', Buffer.from('\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x83\x81\x02\x86\x86A_OPUS\x1f\x43\xb6\x75', 'latin1')],
  ['ogg', 'audio/ogg', Buffer.concat([Buffer.from('OggS\0\x02'), Buffer.alloc(20), Buffer.from('\x01\x13OpusHead'), Buffer.alloc(11)])],
  ['m4a', 'audio/mp4', mp4('soun')],
  ['mp4', 'audio/mp4', mp4('soun')],
] as const

it.each(formats)('identifies %s from the container and keeps audio out of text and vision', async (ext, mime, data) => {
  const name = '语音.' + ext
  const response = await f.upload(name, data)
  expect(response.status).toBe(200)
  const file = await response.json()
  expect(file).toMatchObject({ name, mime, size: data.length })
  const download = await f.get('/api/files/' + file.id)
  expect(download.headers.get('content-type')).toBe(mime)
  expect(download.headers.get('content-disposition')).toContain('inline')
  expect(Buffer.from(await download.arrayBuffer())).toEqual(data)
  const readAttachment = vi.fn()
  const read = f.use('read_attachment', { ...run([file]), readAttachment })
  await expect(read({ id: file.id })).rejects.toMatchObject({ status: 415, message: expect.stringContaining('语音') })
  expect(readAttachment).not.toHaveBeenCalled()
  expect((await f.upload(name, 'fake audio')).status).toBe(415)
})

it('rejects video containers, fake audio magic and truncated frames', async () => {
  expect((await f.upload('video.mp4', mp4('vide'))).status).toBe(415)
  expect((await f.upload('tag.mp3', 'ID3no audio')).status).toBe(415)
  expect((await f.upload('part.mp3', Buffer.from('fffb9000', 'hex'))).status).toBe(415)
  expect((await f.upload('bad.wav', 'RIFF1234WAVE')).status).toBe(415)
  expect((await f.upload('bad.ogg', 'OggS')).status).toBe(415)
})
