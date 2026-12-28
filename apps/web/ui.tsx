import type { ReactNode } from 'react'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, DialogClose } from '@ui-sdk/react/dialog'
import { X } from 'lucide-react'
export function Bloom() {
  return (
    <span className="vb-bloom" aria-hidden="true">
      {Array.from({ length: 10 }, (_, index) => (
        <i key={index} />
      ))}
    </span>
  )
}
export function Modal({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  wide?: boolean
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogBackdrop className="vb-overlay" />
      <DialogContent className={'vb-modal' + (wide ? ' vb-wide' : '')}>
        <div className="vb-modal-title">
          <DialogTitle>{title}</DialogTitle>
          <DialogClose className="vb-icon" aria-label="关闭">
            <X size={19} />
          </DialogClose>
        </div>
        <div className="vb-modal-body">{children}</div>
      </DialogContent>
    </Dialog>
  )
}
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重试')
