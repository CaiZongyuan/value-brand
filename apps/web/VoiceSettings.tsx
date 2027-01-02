import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import Volume from 'kubai-icons-react/line/icons/volume-2'
import VolumeOff from 'kubai-icons-react/line/icons/volume-x'
import Play from 'kubai-icons-react/line/icons/play'
import Trash from 'kubai-icons-react/line/icons/trash'
import { speechVoices, type VoiceProfile } from '../../packages/contracts'
import { Button, IconButton, Modal } from '../../packages/ui/controls'
import { Check, ChevronRight, Plus, Square } from '../../packages/ui/icons'
import { t, useLocale } from '../../packages/ui/i18n'
import { platform } from '../mobile/bridge'
import { createReader, stopReading } from './localSpeech'
import { voiceService, type RequestAudio, type VoiceService } from './speechService'
import { VoiceSample } from './VoiceSample'
import { usePhoneLayout } from './PhoneInput'
import './voice-settings.css'

type Preferences = { automatic: boolean; speaker: string }
type Settings = Preferences & { save: (next: Preferences) => void; service?: VoiceService }
const defaults: Preferences = { automatic: false, speaker: 'katy' }
const VoiceContext = createContext<Settings | null>(null)

function load(key: string): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    const old = value?.voices?.zh ?? value?.voices?.en
    const fallback = ['wei', 'hao', 'oscar'].includes(old) ? 'rick' : 'katy'
    const speaker = typeof value?.speaker === 'string' ? value.speaker : fallback
    return { automatic: value?.automatic === true, speaker }
  } catch {
    return defaults
  }
}

export function VoicePreferences({ storageKey, service: request, children }: {
  storageKey: string; service?: RequestAudio; children: ReactNode
}) {
  const service = useMemo(() => voiceService(storageKey, request), [storageKey, request])
  const [settings, update] = useState(() => load(storageKey))
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === storageKey) update(load(storageKey))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [storageKey])
  function save(next: Preferences) {
    update(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { return }
  }
  return <VoiceContext value={{ ...settings, save, service }}>{children}</VoiceContext>
}

export function useVoicePreferences() {
  return useContext(VoiceContext)
}

export function AutoReadButton() {
  const prefs = useVoicePreferences()
  if (!prefs) return null
  const { automatic, speaker, save } = prefs
  const label = automatic ? t('关闭自动朗读', 'Disable auto-read') : t('开启自动朗读', 'Enable auto-read')
  return <IconButton aria-label={label} title={label} data-ui-round=""
    data-agent-confirm={automatic ? undefined : t('自动播放后续回复', 'Read new replies aloud')}
    onClick={() => save({ automatic: !automatic, speaker })}>
    {automatic ? <Volume size={20} /> : <VolumeOff size={20} />}
  </IconButton>
}

const presets: VoiceProfile[] = speechVoices.map(id => ({ id, name: id === 'katy' ? 'Katy' : 'Rick' }))

function VoicePicker({ prefs, close }: { prefs: Settings; close(): void }) {
  const locale = useLocale()
  const phone = usePhoneLayout()
  const [adding, setAdding] = useState(false)
  const [personal, setPersonal] = useState<VoiceProfile[]>([])
  const [preview, setPreview] = useState<string>()
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState<VoiceProfile>()
  const [busy, setBusy] = useState(false)
  const reader = useRef<ReturnType<typeof createReader>>(null)
  const { speaker, automatic, save, service } = prefs
  const sync = useEffectEvent((rows: VoiceProfile[]) => {
    setPersonal(rows)
    if (![...presets, ...rows].some(row => row.id === speaker)) save({ automatic, speaker: 'katy' })
  })
  useEffect(() => {
    if (!service || adding) return
    const controller = new AbortController()
    const { signal } = controller
    void service.list(AbortSignal.any([signal, AbortSignal.timeout(15000)]))
      .then(rows => {
        if (!signal.aborted) sync(rows)
      }).catch(() => {
        if (!signal.aborted) setError(t('自建音色加载失败，请重新打开设置。', 'Reopen settings to load your voices.'))
      })
    return () => controller.abort()
  }, [service, adding])
  useEffect(() => {
    if (service?.onDevice && !adding) service.prepare(speaker)
  }, [service, speaker, adding])
  useEffect(() => () => reader.current?.stop(), [service])
  function listen(id: string) {
    reader.current?.stop()
    setError('')
    if (preview === id) return
    setPreview(id)
    const output = createReader(() => {}, failed => {
      reader.current = null
      setPreview(undefined)
      if (failed) setError(t('试听失败，请核对样本或稍后重试。', 'Could not play the sample. Check the recording or try again.'))
    }, { service, speaker: id, preview: true })
    reader.current = output
    output.update(locale === 'en' ? 'Hello! What would you like to talk about today?' : '你好，今天想和我聊点什么？', true)
  }
  async function remove(profile: VoiceProfile) {
    if (!service || busy) return
    setBusy(true)
    setError('')
    try {
      await service.remove(profile.id)
      if (speaker === profile.id) save({ automatic, speaker: 'katy' })
      setPersonal(rows => rows.filter(row => row.id !== profile.id))
      setRemoving(undefined)
    } catch {
      setError(t('删除失败，请重试。', 'Could not delete this voice. Try again.'))
    } finally {
      setBusy(false)
    }
  }
  const title = t('音色与朗读', 'Voice and playback')
  const add = t('新增音色', 'Add voice')
  if (adding && service) return <Modal title={add} onClose={() => setAdding(false)}>
    <VoiceSample service={service} cancel={() => setAdding(false)} saved={profile => {
      save({ automatic, speaker: profile.id })
      setPersonal(rows => [...rows.filter(row => row.id !== profile.id), profile])
      setAdding(false)
    }} />
  </Modal>
  return <Modal title={title} onClose={close}>
    <div className="vb-voice-settings">
      <label className="vb-voice-default">
        <span>{t('自动朗读新回复', 'Read new replies aloud')}<small>{t('仅限本机发起的私人助手对话', 'Only private assistant chats started on this device')}</small></span>
        <Switch aria-label={t('自动朗读新回复', 'Read new replies aloud')} checked={automatic}
          data-agent-confirm={automatic ? undefined : t('自动播放后续回复', 'Read new replies aloud')}
          onCheckedChange={checked => save({ automatic: checked, speaker })}><SwitchThumb /></Switch>
      </label>
      {service ? <>
        <RadioGroup<string> aria-label={t('朗读音色', 'Speaking voice')} value={speaker} className="vb-voice-choices"
          onValueChange={value => { if (value) save({ automatic, speaker: value }) }}>
          {[...presets, ...personal].map(profile => {
            const { id, name } = profile
            const custom = id !== 'katy' && id !== 'rick'
            return <div key={id} className="vb-voice-choice">
              <Radio value={id} aria-label={name}>
                <span aria-hidden="true">{name.slice(0, 1)}</span>
                <strong>{name}<small>{custom ? t('我的音色', 'My voice') : id === 'katy' ? t('女声', 'Female') : t('男声', 'Male')}</small></strong>
                {speaker === id && <Check size={16} />}
              </Radio>
              <IconButton aria-label={(preview === id ? t('停止试听 ', 'Stop preview ') : t('试听 ', 'Preview ')) + name}
                data-agent-confirm={preview === id ? undefined : t('播放音色样本', 'Play voice sample')}
                onClick={() => listen(id)}>{preview === id ? <Square size={16} /> : <Play size={16} />}</IconButton>
              {custom && <IconButton aria-label={t('删除音色 ', 'Delete voice ') + name} disabled={busy}
                onClick={() => { reader.current?.stop(); setRemoving(profile) }}><Trash size={16} /></IconButton>}
            </div>
          })}
        </RadioGroup>
        {removing ? <div className="vb-voice-delete">
          <p>{(service.onDevice ? t('删除本机音色「', 'Delete device voice “') : t('删除音色和录音样本「', 'Delete voice and recording “')) + removing.name + t('」？', '”?')}</p>
          <div className="vb-sample-actions">
            <Button disabled={busy} onClick={() => setRemoving(undefined)}>{t('取消', 'Cancel')}</Button>
            <Button variant="danger" disabled={busy} data-agent-confirm={t('删除音色和样本', 'Delete voice and sample')}
              onClick={() => void remove(removing)}>{t('确认删除', 'Confirm deletion')}</Button>
          </div>
        </div> : <Button onClick={() => { reader.current?.stop(); setError(''); setAdding(true) }}><Plus />{add}</Button>}
      </> : <small>{t('端侧朗读仅支持 NeuTTS（不使用系统朗读）。安装或启用本机 NeuTTS 模型后即可选择音色并朗读。', 'On-device playback uses NeuTTS only (no system TTS). Stage or enable local NeuTTS weights to select voices.')}</small>}
      {error && <p role="alert">{error}</p>}
      {phone ? <small>{t('长按空白输入框说话，松开发送。上滑取消，右滑转文字。', 'Hold the empty message field to talk. Release to send, slide up to cancel or right to edit.')}</small>
        : (platform === 'web' || platform === 'desktop') && <small><kbd>Alt + S</kbd> {t('按住说话，松开完成。轻按可开始或结束听写。', 'Hold to dictate, release to finish. Tap to start or finish.')}</small>}
    </div>
  </Modal>
}

export function VoiceSettings() {
  const prefs = useVoicePreferences()
  const [open, setOpen] = useState(false)
  if (!prefs) return null
  return <>
    <Button className="vb-health-entry" variant="ghost" aria-haspopup="dialog" onClick={() => { stopReading(); setOpen(true) }}>
      <Volume size={20} />{t('音色与朗读', 'Voice and playback')}<ChevronRight />
    </Button>
    {open && createPortal(<VoicePicker prefs={prefs} close={() => setOpen(false)} />, document.body)}
  </>
}
