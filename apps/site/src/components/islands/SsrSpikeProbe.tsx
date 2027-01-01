import { useState } from 'react'
import { Button, Input, Modal } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'

// Milestone A SSR/Hydration spike probe validating @ui-sdk/react controls inside Astro static build.
export function SsrSpikeProbe({ locale }: { locale: 'en' | 'zh-CN' }) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)

  return (
    <div data-air="" data-ssr-spike="" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
      <Input
        aria-label={zh ? '测试输入框' : 'Probe input'}
        placeholder={zh ? '验证 @ui-sdk/react SSR 输入…' : 'Verify @ui-sdk/react SSR input…'}
        value={text}
        onValueChange={(next) => setText(next)}
        style={{ maxWidth: '280px' }}
      />
      <Button variant="primary" onClick={() => setOpen(true)}>
        {zh ? '验证 Dialog 弹窗' : 'Test Dialog'}
      </Button>
      {open && (
        <Modal title={zh ? 'UI SDK SSR 弹窗验证' : 'UI SDK SSR Dialog Check'} onClose={() => setOpen(false)}>
          <p style={{ marginTop: 0, fontSize: '14px' }}>
            {zh
              ? `当前输入：${text || '（空）'} · 原生 Top Layer 渲染正常。`
              : `Current input: ${text || '(empty)'} · Native Top Layer dialog active.`}
          </p>
          <div className="vb-actions">
            <Button variant="primary" onClick={() => setOpen(false)}>
              {zh ? '关闭' : 'Close'}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}
