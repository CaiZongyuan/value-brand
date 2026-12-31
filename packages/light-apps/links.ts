export type ShareInstance = { server: string; instance: string }

export function shareUrl({ server, instance }: ShareInstance, id: string) {
  return server + '/#' + new URLSearchParams({ light: id, instance })
}

export function sharedListId(url: string, { server, instance }: ShareInstance) {
  try {
    const { origin, hash, username, password } = new URL(url)
    if (origin !== server || username || password) return
    const query = new URLSearchParams(hash.slice(1))
    const id = query.get('light')
    if (query.get('instance') === instance && id && /^[a-zA-Z0-9_-]{20,128}$/.test(id)) return id
  } catch {
    return undefined
  }
}
