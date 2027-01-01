export interface VoiceCaptionSegment {
  readonly startSec: number
  readonly endSec: number
  readonly fioState: 'listening' | 'thinking' | 'speaking' | 'done'
  readonly text: string
}

export interface D5VoiceSample {
  readonly locale: 'en' | 'zh-CN'
  readonly audioPath: string
  readonly durationSec: number
  readonly voiceCredit: string
  readonly promptText: string
  readonly segments: readonly VoiceCaptionSegment[]
}

// Hand-corrected captions synced to owned local-Qwen3-TTS recordings in public/audio/.
export const D5_VOICE_SAMPLES: Record<'en' | 'zh-CN', D5VoiceSample> = {
  en: {
    locale: 'en',
    audioPath: 'audio/d5-fio-en.mp3',
    durationSec: 12.24,
    voiceCredit: 'Recorded local Qwen3-TTS sample (Serena) · Explicit play only',
    promptText: '“Fio, check Thursday’s Pilates schedule and save the Kyoto prep list for desktop.”',
    segments: [
      { startSec: 0, endSec: 3.6, fioState: 'speaking', text: 'Got it. I checked Thursday’s Pilates studio schedule,' },
      { startSec: 3.6, endSec: 7.0, fioState: 'speaking', text: 'drafted a 5-day Kyoto prep list for your team,' },
      { startSec: 7.0, endSec: 12.24, fioState: 'speaking', text: 'and saved the mini-app to your local workspace so it’s ready on desktop too.' },
    ],
  },
  'zh-CN': {
    locale: 'zh-CN',
    audioPath: 'audio/d5-fio-zh.mp3',
    durationSec: 13.12,
    voiceCredit: '自有本地 Qwen3-TTS 语音样例（Vivian）· 仅在主动点击后播放',
    promptText: '「Fio，帮我核对周四普拉提排课，顺手把五日京都团队清单保存到桌面端。」',
    segments: [
      { startSec: 0, endSec: 3.7, fioState: 'speaking', text: '好的，我核对了周四的普拉提排课，' },
      { startSec: 3.7, endSec: 7.0, fioState: 'speaking', text: '整理好五日京都团队行程清单，' },
      { startSec: 7.0, endSec: 13.12, fioState: 'speaking', text: '并把小应用保存到你的本地空间，电脑端也能直接接着改。' },
    ],
  },
}
