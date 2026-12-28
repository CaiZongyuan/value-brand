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
