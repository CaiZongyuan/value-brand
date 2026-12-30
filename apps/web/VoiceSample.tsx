import { useEffect, useRef, useState } from 'react'
import { FileInput, FileInputTrigger } from '@ui-sdk/react/file-input'
import Mic from 'kubai-icons-react/line/icons/mic'
import { voiceSampleRate, voiceSampleSeconds, type VoiceProfile } from '../../packages/contracts'
import { Button, Input, Textarea } from '../../packages/ui/controls'
import { FileText } from '../../packages/ui/icons'
import { t, useLocale } from '../../packages/ui/i18n'
import { byteLimit } from './attachmentFiles'
import { localEngine, transcribe } from './localTranscription'
import type { RequestAudio } from './localSpeech'
import { VoiceRecorder } from './VoiceRecorder'
import { errorMessage } from './ui'

export async function prepareSample(file: File) {
  if (!file.size || file.size > byteLimit) throw new Error()
  const decoder = new OfflineAudioContext(1, 1, voiceSampleRate)
  const decoded = await decoder.decodeAudioData(await file.arrayBuffer())
  const frames = Math.min(decoded.length, voiceSampleRate * voiceSampleSeconds)
  if (frames < voiceSampleRate) throw new Error()
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, channel) => decoded.getChannelData(channel))
  const bytes = new ArrayBuffer(44 + frames * 2)
  const view = new DataView(bytes)
  const label = (offset: number, value: string) => new Uint8Array(bytes, offset, value.length).set(new TextEncoder().encode(value))
  label(0, 'RIFF')
  view.setUint32(4, bytes.byteLength - 8, true)
  label(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, voiceSampleRate, true)
  view.setUint32(28, voiceSampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  label(36, 'data')
  view.setUint32(40, frames * 2, true)
  for (let index = 0; index < frames; index++) {
    let value = 0
    for (const channel of channels) value += channel[index]
    view.setInt16(44 + index * 2, Math.max(-32768, Math.min(32767, value / channels.length * 32768)), true)
  }
  return { wav: new Blob([bytes], { type: 'audio/wav' }), clipped: frames < decoded.length }
}

type Sample = Awaited<ReturnType<typeof prepareSample>> & { url: string; id: string }

export function VoiceSample({ service, saved, cancel }: {
  service: RequestAudio
  saved: (profile: VoiceProfile) => void
  cancel: () => void
}) {
  const lang = useLocale() === 'en' ? 'en-US' : 'zh-CN'
  const [name, setName] = useState('')
  const [file, setFile] = useState<File>()
  const [sample, setSample] = useState<Sample>()
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [recognizing, setRecognizing] = useState(false)
  const [saving, setSaving] = useState(false)
  const edited = useRef(false)
  const upload = useRef<AbortController>(null)

  useEffect(() => () => upload.current?.abort(), [])
  useEffect(() => {
    if (!file) return
    const controller = new AbortController()
    const { signal } = controller
    let url: string | undefined
    setError('')
    setText('')
    setSample(undefined)
    setRecognizing(false)
    edited.current = false
    async function process(selected: File) {
      const result = await prepareSample(selected)
      if (signal.aborted) return
      url = URL.createObjectURL(result.wav)
      setSample({ ...result, url, id: crypto.randomUUID() })
      setRecognizing(true)
      try {
        const engine = await localEngine(lang, result.wav.type)
        if (!engine || signal.aborted) return
        const recognized = await transcribe(engine, lang, result.wav, signal)
        if (!signal.aborted && !edited.current) setText(recognized)
      } catch {
        // Manual transcription is available when the device has no recognition pack.
      } finally {
        if (!signal.aborted) setRecognizing(false)
      }
    }
    void process(file).catch(() => {
      if (!signal.aborted) setError(t('无法读取样本。请选择至少 1 秒、8 MiB 以内的音频。', 'Choose a supported audio file of at least one second, up to 8 MiB.'))
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [file, lang])

  async function save() {
    if (!sample || !name.trim() || !text.trim() || upload.current) return
    const controller = new AbortController()
    upload.current = controller
    setSaving(true)
    setError('')
    const body = new FormData()
    body.set('id', sample.id)
    body.set('name', name.trim())
    body.set('transcript', text.trim())
    body.set('reference', sample.wav, 'reference.wav')
    try {
      const response = await service('/api/speech/voices', { method: 'POST', body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) })
      const profile: VoiceProfile = await response.json()
      if (!controller.signal.aborted) saved(profile)
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorMessage(reason))
    } finally {
      upload.current = null
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const choose = t('选择音频文件', 'Choose audio file')
  return <div className="vb-voice-settings vb-voice-sample">
    <small>{t('建议使用 5–8 秒清晰的单人语音。最多取前 20 秒，文件上限 8 MiB。', 'Use 5–8 seconds of one clear voice. Only the first 20 seconds are used, up to 8 MiB.')}</small>
    <div className="vb-sample-actions">
      <VoiceRecorder disabled={saving} maxSeconds={voiceSampleSeconds} review={files => setFile(files[0])} toast={setError}>
        {record => <Button onClick={record} disabled={saving} data-agent-confirm={t('打开麦克风录制音色样本', 'Record a voice sample')}>
          <Mic size={18} />{t('录制样本', 'Record sample')}
        </Button>}
      </VoiceRecorder>
      <FileInput aria-label={choose} value={[]} accept="audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac" maxSize={byteLimit} maxFiles={1}
        disabled={saving} onValueChange={files => { if (files[0]) setFile(files[0]) }}
        onReject={() => setError(t('请选择 8 MiB 以内的音频文件。', 'Choose an audio file up to 8 MiB.'))}>
        <FileInputTrigger data-ui-button="outline"><FileText size={18} />{choose}</FileInputTrigger>
      </FileInput>
    </div>
    {file && !sample && !error && <small role="status">{t('正在处理音频…', 'Preparing audio…')}</small>}
    {sample && <>
      <audio aria-label={t('播放原音', 'Play recording')} controls src={sample.url} />
      {sample.clipped && <small>{t('已截取前 20 秒，请核对这一段的原文。', 'Check the text against the first 20 seconds.')}</small>}
    </>}
    <label>{t('音色名称', 'Voice name')}
      <Input maxLength={40} disabled={saving} value={name} onValueChange={setName} />
    </label>
    {sample && <label>{t('录音原文', 'Recording transcript')}
      <Textarea rows={3} data-agent-hidden maxLength={1000} disabled={saving} value={text}
        placeholder={recognizing ? t('本机转写中…', 'Transcribing on device…') : t('请填写录音里实际说的话', 'Enter the words spoken in the recording')}
        onValueChange={value => { edited.current = true; setText(value) }} />
    </label>}
    <small>{t('保存后，样本和原文将存入当前实例，仅你的账号可用。', 'Saving stores the recording and transcript on this instance for your account only.')}</small>
    {error && <p role="alert">{error}</p>}
    <div className="vb-sample-actions">
      <Button variant="ghost" onClick={cancel}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" disabled={!sample || !name.trim() || !text.trim() || saving} onClick={() => void save()}
        data-agent-confirm={t('上传样本和原文并设为当前音色', 'Upload the sample and transcript and use this voice')}>
        {saving ? t('正在保存…', 'Saving…') : t('保存并使用', 'Save and use')}
      </Button>
    </div>
  </div>
}
