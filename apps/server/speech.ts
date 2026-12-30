import type { DatabaseSync } from 'node:sqlite'
import { request, type IncomingMessage } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import {
  speechLanguage, speechVoices, voiceSampleRate, voiceSampleSeconds, type SpeechInput, type VoiceProfile,
} from '../../packages/contracts/index.ts'
import { type App, UserError } from '../../packages/contracts/server.ts'

type Reference = { transcript: string; sample: Blob }
const input: z.ZodType<SpeechInput> = z.strictObject({
  text: z.string().trim().min(1).max(320),
  speaker: z.union([z.enum(speechVoices), z.uuid()]).optional(),
})
const details = z.object({
  id: z.uuid(), name: z.string().trim().min(1).max(40), transcript: z.string().trim().min(1).max(1000),
})

export function loadVoices(dir: string) {
  const transcript = readFileSync(join(dir, 'transcript.txt'), 'utf8').trim()
  if (!transcript) throw new Error('Missing voice transcript')
  const voices = new Map<string, Reference>()
  for (const id of speechVoices) {
    const sample = new Blob([readFileSync(join(dir, id + '.wav'))], { type: 'audio/wav' })
    voices.set(id, { transcript, sample })
  }
  return voices
}

async function synthesize(text: string, voice: Reference, signal: AbortSignal) {
  const form = new FormData()
  form.set('text', text)
  form.set('language', speechLanguage(voice.transcript))
  form.set('mode', 'clone')
  form.set('reference', voice.sample, 'reference.wav')
  form.set('transcript', voice.transcript)
  const encoded = new Response(form)
  const content = Buffer.from(await encoded.arrayBuffer())
  const audio = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request('http://127.0.0.1:7860/api/tts', {
      method: 'POST', signal,
      headers: { 'Content-Type': encoded.headers.get('content-type')!, 'Content-Length': content.length },
    }, resolve)
    req.on('error', reject)
    req.end(content)
  })
  const length = Number(audio.headers['content-length'])
  if (audio.statusCode !== 200 || !audio.headers['content-type']?.startsWith('audio/wav') ||
      !Number.isSafeInteger(length) || length <= 44 || length > 8 * 1024 * 1024) {
    audio.destroy()
    throw new Error('Invalid speech response')
  }
  const chunks: Buffer[] = []
  for await (const chunk of audio) chunks.push(chunk)
  const wav = Buffer.concat(chunks)
  if (wav.length !== length || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV')
  }
  return wav
}

// Clients normalize recordings to a mono PCM16 WAV with a 44-byte header before upload.
function checkSample(wav: Buffer) {
  if (wav.length < 44 + voiceSampleRate * 2 || wav.length > 44 + voiceSampleRate * voiceSampleSeconds * 2 ||
      wav.length % 2 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('ascii', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== voiceSampleRate ||
      wav.readUInt32LE(28) !== voiceSampleRate * 2 || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) {
    throw new UserError('请提交 1 到 20 秒的单声道语音样本', 400)
  }
  for (let i = 44; i < wav.length; i += 2) if (Math.abs(wav.readInt16LE(i)) > 100) return
  throw new UserError('没有检测到声音，请重新录音', 400)
}

export function mountSpeech(app: App, voices: Map<string, Reference>, db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS speech_voices (
    userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    id TEXT NOT NULL, name TEXT NOT NULL, transcript TEXT NOT NULL, sample BLOB NOT NULL,
    PRIMARY KEY(userId, id)
  )`)
  const busy = new Set<string>()
  const lookup = db.prepare('SELECT name, transcript, sample FROM speech_voices WHERE userId=? AND id=?')
  const exists = db.prepare('SELECT 1 FROM speech_voices WHERE userId=? AND id=?')
  app.get('/api/speech/voices', c => {
    const rows = db.prepare('SELECT id, name FROM speech_voices WHERE userId=? ORDER BY rowid').all(c.get('user').id)
    return c.json(rows as VoiceProfile[])
  })
  app.post('/api/speech/voices', bodyLimit({ maxSize: 1024 * 1024 }), async c => {
    const body = await c.req.formData().catch(() => null)
    const parsed = details.safeParse(body && Object.fromEntries(body))
    const sample = body?.get('reference')
    if (!parsed.success || !(sample instanceof File)) throw new UserError('请填写音色名、样本和录音原文', 400)
    const user = c.get('user').id
    const { id, name, transcript } = parsed.data
    const wav = Buffer.from(await sample.arrayBuffer())
    checkSample(wav)
    const existing = lookup.get(user, id)
    if (existing) {
      if (existing.name !== name || existing.transcript !== transcript || !wav.equals(existing.sample as Uint8Array)) {
        throw new UserError('音色已保存，请刷新列表', 409)
      }
    } else {
      db.prepare('INSERT INTO speech_voices (userId,id,name,transcript,sample) VALUES (?,?,?,?,?)')
        .run(user, id, name, transcript, wav)
    }
    return c.json({ id, name })
  })
  app.delete('/api/speech/voices/:id', c => {
    db.prepare('DELETE FROM speech_voices WHERE userId=? AND id=?').run(c.get('user').id, c.req.param('id'))
    return c.body(null, 204)
  })
  app.post('/api/speech', bodyLimit({ maxSize: 4096 }), async c => {
    const parsed = input.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw new UserError('请提交一段朗读文字', 400)
    const { speaker = 'katy', text } = parsed.data
    const user = c.get('user').id
    if (busy.has(user) || busy.size >= 4) throw new UserError('语音合成繁忙，请稍后重试', 429)
    let voice = voices.get(speaker)
    if (!voice) {
      const row = lookup.get(user, speaker)
      if (!row) throw new UserError('音色已不可用，请重新选择', 404)
      voice = { transcript: String(row.transcript), sample: new Blob([Buffer.from(row.sample as Uint8Array)], { type: 'audio/wav' }) }
    }
    busy.add(user)
    try {
      const bytes = await synthesize(text, voice, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45000)]))
      if (!voices.has(speaker) && !exists.get(user, speaker)) throw new UserError('音色已删除', 404)
      return c.body(bytes, 200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' })
    } catch (error) {
      if (error instanceof UserError) throw error
      throw new UserError('语音合成暂时不可用，请稍后重试', 503)
    } finally {
      busy.delete(user)
    }
  })
}
