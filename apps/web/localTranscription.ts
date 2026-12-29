type Recognition = {
  lang: string
  processLocally: boolean
  continuous: boolean
  start(track: MediaStreamTrack): void
  stop(): void
  abort(): void
  onstart: (() => void) | null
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
  const Engine = engineFor(window)
  if (!Engine?.available || !('processLocally' in Engine.prototype) || !Engine.prototype.start ||
      !window.AudioContext?.prototype.createMediaStreamDestination || !window.AudioContext.prototype.createMediaElementSource ||
      !document.createElement('audio').canPlayType(mime)) return
  const status = await Engine.available({ langs: [lang], processLocally: true })
  if (status === 'available' && acceptsTrack()) return Engine
}

export async function transcribe(Engine: Engine, lang: string, blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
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
