import type { ComponentProps, ReactNode } from 'react'
import { Button as Primitive } from '@ui-sdk/react/button'
import {
  Dialog as DialogRoot,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
  DialogClose,
} from '@ui-sdk/react/dialog'
import { t } from './i18n'
import { X } from './icons'

export { Input } from '@ui-sdk/react/input'
export { Textarea } from '@ui-sdk/react/textarea'
export {
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@ui-sdk/react/dialog'

export function Dialog(props: ComponentProps<typeof DialogRoot>) {
  return <DialogRoot presentation="auto" {...props} />
}

type ButtonProps = ComponentProps<typeof Primitive> & {
  variant?: 'primary' | 'outline' | 'ghost' | 'danger' | 'plain'
}

export function Button({ variant = 'outline', ...props }: ButtonProps) {
  return <Primitive data-ui-button={variant} {...props} />
}

export function IconButton({ 'aria-label': label, title, ...props }: ButtonProps & { 'aria-label': string }) {
  return <Button variant="ghost" data-ui-icon="" title={title ?? label} aria-label={label} {...props} />
}

export function Modal({
  title,
  onClose,
  children,
  wide = false,
  initialFocus,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  wide?: boolean
  initialFocus?: string
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogBackdrop className="vb-overlay" />
      <DialogContent initialFocus={initialFocus} className={'vb-modal' + (wide ? ' vb-wide' : '')}>
        <div className="vb-modal-title">
          <DialogTitle>{title}</DialogTitle>
          <DialogClose className="vb-icon" aria-label={t('关闭', 'Close')}>
            <X size={19} />
          </DialogClose>
        </div>
        <div className="vb-modal-body">{children}</div>
      </DialogContent>
    </Dialog>
  )
}
