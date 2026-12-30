import { hasTinyAsr, listenTiny, transcribeFile } from './tinyAsr'

type Recognition = {
  lang: string
  processLocally: boolean
  continuous: boolean
  interimResults: boolean
  start(track?: MediaStreamTrack): void
  stop(): void
  abort(): void
  onstart: (() => void) | null
  onspeechstart: (() => void) | null
  onspeechend: (() => void) | null
  onresult: ((event: SpeechRecognitionEvent) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
}

type Engine = {
  new(): Recognition
  available(options: { langs: string[]; processLocally: true }): Promise<string>
}

function engineFor(target: Window) {
  const api = target as Window & { SpeechRecognition?: Engine; webkitSpeechRecognition?: Engine }
  return api.SpeechRecognition ?? api.webkitSpeechRecognition
}

async function installedEngine(lang: string) {
  const Engine = engineFor(window)
  if (!Engine?.available || !('processLocally' in Engine.prototype) || !Engine.prototype.start) return
  if (await Engine.available({ langs: [lang], processLocally: true }) === 'available') return Engine
}

export type Listening = {
  signal: AbortSignal
  live?: boolean
  level?(value: number): void
  update(stable: string, provisional: string, afterPause?: boolean): void
  finish(text: string): void
  fail(): void
}

export async function listen(lang: string, callbacks: Listening) {
  if (hasTinyAsr(lang)) return listenTiny(lang, callbacks)
  const { signal, update, finish, fail } = callbacks
  const Engine = await installedEngine(lang)
  signal.throwIfAborted()
  if (!Engine) return
  const recognition = new Engine()
  recognition.processLocally = true
  if (!recognition.processLocally) return
  recognition.lang = lang
  recognition.continuous = true
  recognition.interimResults = true
  let stable = ''
  let ended = false
  // Local Web Speech reports speech boundaries but does not expose microphone samples.
  recognition.onspeechstart = () => callbacks.level?.(.4)
  recognition.onspeechend = () => callbacks.level?.(0)
  recognition.onresult = event => {
    if (signal.aborted) return
    const results = Array.from(event.results)
    const text = (final: boolean) => results.filter(result => result.isFinal === final)
      .map(result => result[0].transcript.trim()).join(lang === 'zh-CN' ? '' : ' ')
    stable = text(true)
    update(stable, text(false))
  }
  recognition.onerror = fail
  recognition.onend = () => {
    ended = true
    callbacks.level?.(0)
    finish(stable)
  }
  signal.addEventListener('abort', () => {
    recognition.onspeechstart = recognition.onspeechend = null
    recognition.onerror = recognition.onresult = recognition.onend = null
    if (!ended) recognition.abort()
  }, { once: true })
  if (window.vivianMicrophone && !window.vivianMicrophone.begin()) throw new Error()
  recognition.start()
  return () => recognition.stop()
}

// Both start() overloads have length 0. Probe a detached document so a microphone-only
// implementation cannot open the microphone when it ignores the argument.
function acceptsTrack() {
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.allow = "microphone 'none'"
  document.body.append(frame)
  let probe: Recognition
  try {
    const Engine = frame.contentWindow && engineFor(frame.contentWindow)
    if (!Engine?.prototype.start) return false
    probe = new Engine()
    if (!probe.stop || !probe.abort) return false
    probe.processLocally = true
    if (!probe.processLocally) return false
  } finally {
    frame.remove()
  }
  try {
    Reflect.apply(probe.start, probe, [{}])
  } catch (error) {
    return (error as Error)?.name === 'TypeError'
  }
  return false
}

export async function localEngine(lang: string, mime: string) {
  if (hasTinyAsr(lang) && window.OfflineAudioContext) return 'tiny' as const
  if (!window.AudioContext?.prototype.createMediaStreamDestination || !window.AudioContext.prototype.createMediaElementSource ||
      !document.createElement('audio').canPlayType(mime)) return
  const Engine = await installedEngine(lang)
  if (Engine && acceptsTrack()) return Engine
}

export async function transcribe(Engine: Engine | 'tiny', lang: string, blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
  if (Engine === 'tiny') return transcribeFile(lang, blob, signal)
  const recognition = new Engine()
  recognition.processLocally = true
  if (!recognition.processLocally) throw new Error()
  recognition.lang = lang
  recognition.continuous = true
  const audio = new Audio()
  const context = new AudioContext()
  let url: string | undefined
  let track: MediaStreamTrack | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  let finished = false
  try {
    const output = context.createMediaStreamDestination()
    track = output.stream.getAudioTracks()[0]
    if (track?.kind !== 'audio' || track.readyState !== 'live') throw new Error()
    context.createMediaElementSource(audio).connect(output)
    url = URL.createObjectURL(blob)
    audio.src = url
    const input = track
    return await new Promise<string>((resolve, reject) => {
      let text = ''
      let ended = false
      const fail = () => reject(new Error())
      function watch() {
        clearTimeout(timeout)
        timeout = setTimeout(fail, 15000)
      }
      onAbort = fail
      signal.addEventListener('abort', onAbort, { once: true })
      audio.onerror = fail
      audio.ontimeupdate = watch
      audio.onended = () => {
        ended = true
        watch()
        try { recognition.stop() } catch { fail() }
      }
      recognition.onerror = fail
      recognition.onstart = () => { void audio.play().catch(fail) }
      recognition.onresult = event => {
        text = Array.from(event.results).filter(result => result.isFinal)
          .map(result => result[0].transcript.trim()).join(lang === 'zh-CN' ? '' : ' ').trim()
      }
      recognition.onend = () => {
        finished = true
        if (ended && text) resolve(text)
        else fail()
      }
      watch()
      void context.resume().catch(fail)
      recognition.start(input)
    })
  } finally {
    clearTimeout(timeout)
    if (onAbort) signal.removeEventListener('abort', onAbort)
    recognition.onstart = recognition.onresult = recognition.onend = recognition.onerror = null
    audio.onended = audio.ontimeupdate = audio.onerror = null
    track?.stop()
    audio.pause()
    audio.removeAttribute('src')
    if (url) URL.revokeObjectURL(url)
    void context.close().catch(() => {})
    if (!finished) recognition.abort()
  }
}
