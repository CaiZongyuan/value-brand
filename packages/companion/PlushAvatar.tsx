import { useEffect, useState } from 'react'
import { bonbon, type Activity, type Avatar } from './avatars'
import listening from './bonbon-listening.webp'
import thinking from './bonbon-thinking.webp'
import working from './bonbon-working.webp'
import waiting from './bonbon-waiting.webp'
import speaking from './bonbon-speaking.webp'
import concern from './bonbon-error.webp'

export type { Activity, Avatar } from './avatars'

function resolveAssetSrc(asset: string | { src: string }): string {
  return typeof asset === 'string' ? asset : asset.src
}

const bonbonExpressions: Record<Activity, string | { src: string }> = {
  idle: bonbon.image,
  listening,
  thinking,
  working,
  waiting,
  speaking,
  error: concern,
  done: bonbon.laugh,
}

export interface PlushAvatarProps {
  avatar?: Avatar
  state?: Activity
  size?: number
  showExpressions?: boolean
  interactive?: boolean
  reduced?: boolean
  label?: string
  className?: string
}

// Pure zero-WebGL2, zero-localStorage companion portrait shared by static site demos and lightweight surfaces.
export function PlushAvatar({
  avatar = bonbon,
  state = 'idle',
  size = 72,
  showExpressions = true,
  interactive = false,
  reduced = false,
  label,
  className,
}: PlushAvatarProps) {
  const [greeting, setGreeting] = useState(false)

  useEffect(() => {
    if (!greeting) return
    const timer = globalThis.setTimeout(() => setGreeting(false), 1150)
    return () => globalThis.clearTimeout(timer)
  }, [greeting])

  const rawSrc = greeting || state === 'done'
    ? avatar.laugh
    : showExpressions && avatar.shape === bonbon.shape
      ? bonbonExpressions[state]
      : avatar.image
  const src = resolveAssetSrc(rawSrc as string | { src: string })

  const img = (
    <img
      src={src}
      width={size}
      height={size}
      alt={label ?? ''}
      draggable={false}
      style={{ width: size, height: size, objectFit: 'contain', display: 'block' }}
    />
  )

  if (!interactive) {
    return (
      <span
        className={className}
        data-plush-avatar=""
        data-activity={state}
        data-reduced={reduced || undefined}
        style={{ display: 'inline-grid', placeItems: 'center', width: size, height: size }}
      >
        {img}
      </span>
    )
  }

  return (
    <button
      type="button"
      className={className}
      data-plush-avatar=""
      data-activity={state}
      data-greeting={greeting || undefined}
      data-reduced={reduced || undefined}
      aria-label={label ?? 'Say hello to Fio'}
      onClick={() => setGreeting(true)}
      style={{
        display: 'inline-grid',
        placeItems: 'center',
        width: size,
        height: size,
        padding: 0,
        border: 0,
        background: 'transparent',
        cursor: 'pointer',
      }}
    >
      {img}
    </button>
  )
}
