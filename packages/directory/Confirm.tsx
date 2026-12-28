"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { useEffect, useEffectEvent, useState } from 'react'
import { t } from '../ui/i18n.ts'

export function useDirectoryBack(enabled: boolean, onBack: () => void) {
  const goBack = useEffectEvent(onBack)
  useEffect(() => {
    if (!enabled) return
    function back(event: Event) {
      event.preventDefault()
      event.stopImmediatePropagation()
      goBack()
    }
    window.addEventListener('value-brand-back', back, true)
    return () => window.removeEventListener('value-brand-back', back, true)
  }, [enabled])
}

type Confirmation = {
  label: string
  title: string
  detail: string
  disabled: boolean
  variant?: 'primary' | 'outline' | 'danger'
  onConfirm: () => Promise<void>
}

export function Confirm({ label, title, detail, disabled, variant = 'danger', onConfirm }: Confirmation) {
  const [open, setOpen] = useState(false)
  useDirectoryBack(open, () => setOpen(false))
  return (
    <AlertDialog open={open} onOpenChange={(next, details) => {
      setOpen(next)
      if (!next && details.returnValue === 'confirm') void onConfirm()
    }}>
      <AlertDialogTrigger data-ui-button={variant} disabled={disabled} aria-label={title}>{label}</AlertDialogTrigger>
      <AlertDialogBackdrop className="vb-overlay" />
      <AlertDialogContent className="vb-modal dir-confirm">
        <div className="vb-modal-body">
          <AlertDialogTitle>{title + t('？', '?')}</AlertDialogTitle>
          <AlertDialogDescription className="dir-note">{detail}</AlertDialogDescription>
        </div>
        <div className="dir-actions dir-footer">
          <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
          <AlertDialogClose value="confirm" data-agent-confirm={title + t('。', '. ') + detail}
            data-ui-button={variant === 'primary' ? 'primary' : 'danger'}>
            {t('确认' + label, 'Confirm')}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
