import { useEffect, useState } from 'react'

export function useExpandedPreview() {
  const [expanded, expand] = useState(false)
  useEffect(() => {
    if (!expanded) return
    function close(event: Event) {
      if (event instanceof KeyboardEvent && (event.key !== 'Escape' || event.isComposing)) return
      if (event.defaultPrevented || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      expand(false)
    }
    window.addEventListener('value-brand-back', close, true)
    window.addEventListener('keydown', close, true)
    return () => {
      window.removeEventListener('value-brand-back', close, true)
      window.removeEventListener('keydown', close, true)
    }
  }, [expanded])
  return [expanded, expand] as const
}
