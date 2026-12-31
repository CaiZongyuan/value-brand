// Normalize the copy sent to speech, leaving the visible message and its history intact.
export function spokenText(text: string) {
  return text
    .replace(/(\d)[ \t]*[~～〜][ \t]*(?=\d)/gu, /\p{Script=Han}/u.test(text) ? '$1到' : '$1 to ')
    .replace(/\^[_-]?\^|[:;=]-?[()DP](?=\s|$|[，。！？])/gu, '')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}\uFE0E\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}~～〜]+/gu, '')
    .replace(/[ \t]+(?=[，。！？；：,.!?;:])/gu, '')
    .replace(/(?<=[，。！？；：])[ \t]+(?=\p{Script=Han})/gu, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

// Avoid committing a half word when a long opening arrives without punctuation.
function opening(text: string, afterGreeting: boolean) {
  const chinese = /\p{Script=Han}/u.test(text.slice(0, 16))
  const limit = chinese ? (afterGreeting ? 10 : 14) : 42
  if (text.length < limit + 2) return
  const prefix = text.slice(0, limit)
  const clause = prefix.match(/^.{6,}?(?=然后|但是|所以|不过|接下来|因为|如果|一个|这个|我们)/u)
  if (clause) return clause[0]
  if (chinese && typeof Intl.Segmenter === 'function') {
    const words = new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)
    const boundary = words.containing(limit)?.index
    if (boundary && boundary >= 6) return text.slice(0, boundary)
  }
  return prefix.match(/^.{6,}\s/u)?.[0]
}

export function speechSegment(rest: string, final: boolean, live: boolean, spokenLength: number) {
  const sentence = rest.match(/^[\s\S]{1,159}?(?:[。！？!?\n]|\.(?=\s))/u)?.[0]
  if (live && !final && !sentence) {
    const phrase = rest.match(/^[^。！？!?\n]{2,79}?(?:[，；：]|[,;:](?=\s))/u)?.[0]
    if (phrase) return phrase
    // A brief greeting may finish while the next clause is still arriving.
    if (spokenLength < 8) {
      const start = opening(rest, spokenLength > 0)
      if (start) return start
    }
  }
  if (sentence) return sentence
  if (final || rest.length >= 160) return rest.match(/^[\s\S]{1,159}(?:\s|$)|^[\s\S]{1,160}/u)?.[0]
}
