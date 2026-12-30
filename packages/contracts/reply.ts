const topicPrefix = '<topic-title>'

// A title may arrive one token at a time, before the first visible answer token.
export function topicReply(raw: string, streaming = false) {
  const text = raw.trimStart()
  if (streaming && topicPrefix.startsWith(text)) return { body: '' }
  if (!text.startsWith(topicPrefix)) return { body: raw }
  const end = text.indexOf('</topic-title>')
  if (end < 0) {
    const line = text.indexOf('\n')
    return { body: line < 0 ? '' : text.slice(line + 1).trimStart() }
  }
  const title = text.slice(topicPrefix.length, end).trim()
  const body = text.slice(end + '</topic-title>'.length).trimStart()
  if (!title || /[<>\p{Cc}]/u.test(title) || Array.from(title).length > 48) return { body }
  return { title, body }
}

// A model may echo the transport header on the first line of an answer.
export function replyBody(text: string, streaming = false) {
  const start = text.trimStart()
  if (!start.startsWith('{')) return text
  const newline = start.indexOf('\n')
  if (newline === -1 && streaming && ('{"id"'.startsWith(start) || start.startsWith('{"id"'))) return ''
  try {
    const header = JSON.parse(newline < 0 ? start : start.slice(0, newline))
    if (typeof header?.id === 'string' && typeof header.sender?.id === 'string' &&
        typeof header.time === 'string' && Array.isArray(header.mentions)) {
      return newline < 0 ? '' : start.slice(newline + 1).trimStart()
    }
  } catch {
    // Plain text and incomplete JSON are normal during streaming.
  }
  return text
}
