import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import { extractChecklist } from '../../packages/light-apps/seed'
import type { HubProps } from '../../packages/light-apps/widgets/Hub'
import { Button } from '../../packages/ui/controls'
import { ArrowLeft } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { Bloom } from './ui'

const InlineList = lazy(async () => ({ default: (await import('../../packages/light-apps/view')).InlineList }))
const Library = lazy(async () => ({ default: (await import('../../packages/light-apps/widgets/Hub')).Hub }))

export function LocalApps(props: HubProps) {
  return (
    <Suspense fallback={<div className="vb-loading" aria-busy="true"><Bloom /></div>}>
      <Library key={props.host.scope} {...props} />
    </Suspense>
  )
}

export function OfflineApps({ owner, server, instance, onExit }: {
  owner: string; server: string; instance: string; onExit: () => void
}) {
  const [personal, selectPersonal] = useState(false)
  useEffect(() => {
    function back(event: Event) {
      if (event.defaultPrevented || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      onExit()
    }
    window.addEventListener('value-brand-back', back)
    return () => window.removeEventListener('value-brand-back', back)
  }, [onExit])
  return (
    <main className="vb-direct">
      <header className="vb-topbar">
        <Button variant="ghost" onClick={onExit}><ArrowLeft />{t('返回登录', 'Back to sign in')}</Button>
        <span className="vb-flex" />
        <Button variant="ghost" onClick={() => selectPersonal(value => !value)}>
          {personal ? t('账号应用', 'Account apps') : t('个人模式应用', 'Personal apps')}
        </Button>
      </header>
      <LocalApps host={personal ? { scope: 'vb.personal:' + owner } : { scope: owner, server, instance }} />
    </main>
  )
}

export function ChecklistReply({ scope, source, text, children, existingOnly }: {
  scope: string
  source: string
  text: string
  existingOnly?: boolean
  children: ReactNode
}) {
  const seed = useMemo(() => extractChecklist(text), [text])
  const [original, showOriginal] = useState(false)
  const [local, setLocal] = useState(!existingOnly)
  useEffect(() => {
    if (!seed || local || !existingOnly) return
    let current = true
    void import('../../packages/light-apps/store').then(({ openList }) => openList(scope, source))
      .then(saved => { if (current && saved) setLocal(true) })
      .catch(() => { /* The original reply stays available if local storage is blocked. */ })
    return () => { current = false }
  }, [scope, source, seed, existingOnly, local])
  if (!seed) return children
  if (!local && existingOnly) return <>
    {children}
    <Button onClick={() => setLocal(true)}>{t('在本机使用清单', 'Use checklist on this device')}</Button>
  </>
  return (
    <Suspense fallback={children}>
      <InlineList key={JSON.stringify([scope, source])} scope={scope} id={source} seed={seed} />
      <Button variant="ghost" aria-expanded={original} onClick={() => showOriginal(value => !value)}>
        {original ? t('收起原回复', 'Hide original reply') : t('查看原回复', 'Show original reply')}
      </Button>
      <div hidden={!original}>{children}</div>
    </Suspense>
  )
}
