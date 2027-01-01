import { useEffect, useRef, useState } from 'react'
import { Button } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'
import { PlushAvatar } from '@vb/companion/PlushAvatar.tsx'
import { readDemoStorage } from '../../demos/core/storage.ts'
import { KYOTO_SCENARIOS, savedD2Schema, seedChecklistItems } from '../../demos/fixtures/d2-kyoto.ts'
import { D5_VOICE_SAMPLES } from '../../demos/fixtures/d5-voice.ts'

export interface D5VoiceContinuityIslandProps {
  locale: 'en' | 'zh-CN'
  baseUrl?: string
}

export function D5VoiceContinuityIsland({ locale, baseUrl = '/' }: D5VoiceContinuityIslandProps) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'
  const sample = D5_VOICE_SAMPLES[locale]
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const audioSrc = `${normalizedBase}${sample.audioPath}`

  const containerRef = useRef<HTMLDivElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [showCaptions, setShowCaptions] = useState(true)
  const [currentSec, setCurrentSec] = useState(0)
  const [handoffStep, setHandoffStep] = useState<'phone' | 'sync' | 'desktop'>('phone')

  const [syncedItems] = useState(() => {
    const saved = readDemoStorage('d2:kyoto', savedD2Schema)
    if (saved && saved.items.length > 0) return saved.items.slice(0, 4)
    return seedChecklistItems(KYOTO_SCENARIOS[0], locale).slice(0, 4)
  })

  // Pause audio automatically when scrolled out of viewport or when tab is hidden.
  useEffect(() => {
    const el = containerRef.current
    const onVis = () => {
      if (document.hidden && audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause()
        setPlaying(false)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    let observer: IntersectionObserver | undefined
    if (el && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (!entries[0]?.isIntersecting && audioRef.current && !audioRef.current.paused) {
            audioRef.current.pause()
            setPlaying(false)
          }
        },
        { threshold: 0.05 },
      )
      observer.observe(el)
    }
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      observer?.disconnect()
    }
  }, [])

  function togglePlay() {
    const audio = audioRef.current
    if (!audio) return
    if (playing) {
      audio.pause()
      setPlaying(false)
    } else {
      void audio.play().then(
        () => setPlaying(true),
        () => setPlaying(false),
      )
    }
  }

  function replay() {
    const audio = audioRef.current
    if (!audio) return
    audio.currentTime = 0
    setCurrentSec(0)
    void audio.play().then(
      () => setPlaying(true),
      () => setPlaying(false),
    )
  }

  const activeSegment =
    sample.segments.find((s) => currentSec >= s.startSec && currentSec < s.endSec) ??
    sample.segments[sample.segments.length - 1]
  const fioState = playing ? activeSegment.fioState : currentSec > 0 ? 'done' : 'idle'

  return (
    <div ref={containerRef} className="demo-shell" data-air="" data-demo-id="D5">
      <div className="demo-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span className="site-badge" data-status="simulated">
            {zh ? '自有预录语音样例 · 非实时模型调用' : 'Recorded product sample · Not live LLM'}
          </span>
          <span className="demo-disclosure">{sample.voiceCredit}</span>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button variant="outline" onClick={() => setShowCaptions((v) => !v)}>
            {showCaptions ? (zh ? '隐藏字幕' : 'Hide captions') : (zh ? '显示字幕' : 'Show captions')}
          </Button>
        </div>
      </div>

      <audio
        ref={audioRef}
        src={audioSrc}
        preload="none"
        muted={muted}
        onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
        onEnded={() => {
          setPlaying(false)
          setHandoffStep('desktop')
        }}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
        {/* Left: Voice Playback Stage */}
        <div
          style={{
            padding: '24px',
            borderInlineEnd: '1px solid var(--air-hair)',
            background: 'linear-gradient(180deg, rgba(167,200,238,0.28) 0%, #FAFBFD 65%)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: '14px',
          }}
        >
          <p style={{ margin: 0, fontSize: '14px', color: 'var(--air-ink-2)', maxWidth: '420px' }}>
            {sample.promptText}
          </p>

          <div className="fio-presence" data-fio-state={playing ? 'listening' : 'idle'} data-motion-state={playing ? 'running' : 'paused'}>
            <span className="fio-halo" aria-hidden="true" />
            <span className="fio-ring" aria-hidden="true" />
            <span className="fio-ring" aria-hidden="true" />
            <PlushAvatar state={fioState} size={96} label="Fio voice state" />
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <Button variant="primary" onClick={togglePlay}>
              {playing ? (zh ? '暂停播放' : 'Pause sample') : (zh ? '播放 Fio 语音样例' : 'Play Fio voice sample')}
            </Button>
            <Button variant="outline" onClick={replay}>
              {zh ? '重播' : 'Replay'}
            </Button>
            <Button variant="outline" onClick={() => setMuted((m) => !m)}>
              {muted ? (zh ? '取消静音' : 'Unmute') : (zh ? '静音' : 'Mute')}
            </Button>
          </div>

          <div style={{ fontSize: '12px', color: 'var(--site-ink-3)', fontVariantNumeric: 'tabular-nums' }}>
            {currentSec.toFixed(1)}s / {sample.durationSec.toFixed(1)}s · {zh ? '不申请麦克风权限' : 'Zero microphone permissions requested'}
          </div>

          {showCaptions && (
            <div
              aria-live="polite"
              style={{
                width: '100%',
                textAlign: 'start',
                padding: '14px 16px',
                borderRadius: '18px',
                background: 'var(--air-petal-strong)',
                border: '1px solid var(--air-hair)',
                fontSize: '14px',
                lineHeight: 1.65,
              }}
            >
              {sample.segments.map((seg) => {
                const isActive = playing && currentSec >= seg.startSec && currentSec < seg.endSec
                return (
                  <span
                    key={seg.startSec}
                    style={{
                      color: isActive ? 'var(--air-ink)' : 'var(--site-ink-3)',
                      fontWeight: isActive ? 500 : 400,
                      marginInlineEnd: '4px',
                    }}
                  >
                    {seg.text}
                  </span>
                )
              })}
            </div>
          )}
        </div>

        {/* Right: Phone -> Desktop Saved Mini-App Continuity */}
        <div style={{ padding: '24px', background: '#FFFFFF', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 500 }}>
              {zh ? '手机保存 → 桌面接续' : 'Saved on Phone → Resumed on Desktop'}
            </h3>
            <div style={{ display: 'flex', gap: '6px' }}>
              {(
                [
                  { id: 'phone', en: '1. Phone', zh: '1. 手机端' },
                  { id: 'sync', en: '2. Delta', zh: '2. 增量同步' },
                  { id: 'desktop', en: '3. Desktop', zh: '3. 桌面端' },
                ] as const
              ).map((step) => (
                <button
                  key={step.id}
                  type="button"
                  onClick={() => setHandoffStep(step.id)}
                  className="site-badge"
                  data-status={handoffStep === step.id ? 'simulated' : 'planned'}
                  style={{ border: 0, cursor: 'pointer' }}
                >
                  {zh ? step.zh : step.en}
                </button>
              ))}
            </div>
          </div>

          <div
            style={{
              padding: '16px',
              borderRadius: '18px',
              background: 'var(--air-paper)',
              border: '1px solid var(--air-hair)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            <div style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--site-sky-link)' }}>
              {handoffStep === 'phone' && (zh ? 'Android 端侧保存（本地 SQLite / IndexedDB）' : 'Saved locally on Android (offline-ready)')}
              {handoffStep === 'sync' && (zh ? '个人空间增量同步（仅同步已授权小应用状态）' : 'Personal space delta sync (authorized mini-app state only)')}
              {handoffStep === 'desktop' && (zh ? 'Windows / Linux 桌面端原样恢复继续编辑' : 'Resumed seamlessly on Windows / Linux desktop')}
            </div>
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {syncedItems.map((item) => (
                <li
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '8px 12px',
                    borderRadius: '12px',
                    background: '#FFFFFF',
                    border: '1px solid var(--air-hair)',
                    fontSize: '13.5px',
                  }}
                >
                  <span style={{ color: item.checked ? 'var(--site-leaf-text)' : 'var(--site-ink-3)' }}>
                    {item.checked ? '✓' : '○'}
                  </span>
                  <span style={{ textDecoration: item.checked ? 'line-through' : 'none', color: item.checked ? 'var(--site-ink-3)' : 'var(--air-ink)' }}>
                    {item.text}
                  </span>
                </li>
              ))}
            </ul>
            <div style={{ fontSize: '12px', color: 'var(--site-ink-3)' }}>
              {zh
                ? '提示：如果你刚才在 D2 京都清单中勾选或保存了条目，这里会直接联动展示你的修改。'
                : 'Tip: If you edited & saved the D2 Kyoto checklist above, your live demo snapshot appears here automatically.'}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
