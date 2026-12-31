function escapeXml(text: string) {
  return text.replace(/[\p{Cc}\p{Cs}\ufffe\uffff]/gu, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// Generate a self-contained invitation or itinerary. Only text nodes are customizable.
export function imageCard(title: string, lines: string[]) {
  const height = 260 + lines.length * 74
  const rows = lines.map((line, i) => `<text x="84" y="${234 + i * 74}">${escapeXml(line)}</text>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}">
  <rect width="100%" height="100%" fill="#faf9f6"/>
  <path d="M84 64h106" stroke="#ae5235" stroke-width="8"/>
  <text x="84" y="154" font-family="serif" font-size="54" fill="#ae5235">${escapeXml(title)}</text>
  <g font-family="sans-serif" font-size="34" fill="#2b2926">${rows.join('\n')}</g>
</svg>`
}
