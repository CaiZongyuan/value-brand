interface WindowControlsOverlayLike {
  readonly visible: boolean
  addEventListener(type: 'geometrychange', listener: EventListener): void
  removeEventListener(type: 'geometrychange', listener: EventListener): void
}

interface NavigatorWithWco extends Navigator {
  readonly windowControlsOverlay?: WindowControlsOverlayLike
}

export function syncDesktopChrome(view: Window | undefined = typeof window === 'undefined' ? undefined : window): () => void {
  const host = view?.valueBrand
  const root = view?.document?.documentElement
  if (!host || !root) return () => {}

  const platform = host.platform || ''
  if (platform) root.dataset.desktopPlatform = platform
  const overlay = (view.navigator as NavigatorWithWco | undefined)?.windowControlsOverlay ?? null

  const update = () => {
    if (overlay?.visible) root.dataset.desktopWco = 'true'
    else delete root.dataset.desktopWco
  }
  update()
  overlay?.addEventListener('geometrychange', update)
  return () => {
    overlay?.removeEventListener('geometrychange', update)
    delete root.dataset.desktopPlatform
    delete root.dataset.desktopWco
  }
}
