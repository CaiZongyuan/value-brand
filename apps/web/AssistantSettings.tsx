import { lazy, Suspense, useState } from 'react'
import { AgentControlsSettings, useConversationDisplay } from '../../packages/agent-ui'
import { CompanionSettings } from '../../packages/companion'
import { DeviceSettings } from '../../packages/device-client'
import type { ViewProps } from '../../packages/contracts'
import { Button, Modal } from '../../packages/ui/controls'
import { ChevronRight, HandHeart } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { platform } from '../mobile/bridge'
import { useChatDraft } from './ChatDraft'
import { VoiceSettings } from './VoiceSettings'

const HealthPanel = lazy(async () => ({ default: (await import('../../packages/health')).HealthPanel }))
const UpdateSettings = lazy(async () => ({
  default: (await import('../../packages/updates')).UpdateSettings,
}))

function PhoneHealth({ view, mainKey, mainId }: { view: ViewProps; mainKey: string; mainId: string }) {
  const [open, setOpen] = useState(false)
  const draft = useChatDraft(view.api, mainKey)
  const label = t('健康摘要', 'Health summary')
  function addSummary(text: string) {
    const current = draft.snapshot()
    if (current.pending) {
      view.toast(t('请等当前消息发送完成后重试', 'Wait for the current message to finish sending.'))
      return
    }
    draft.edit({ text: [current.text, text].filter(Boolean).join('\n\n') })
    view.openRoom(mainId)
  }
  return (
    <>
      <Button variant="ghost" className="vb-health-entry" onClick={() => setOpen(true)}>
        <HandHeart />
        {label}
        <ChevronRight />
      </Button>
      {open && (
        <Modal title={label} onClose={() => setOpen(false)}>
          <Suspense fallback={<p role="status">{t('正在加载…', 'Loading…')}</p>}>
            <HealthPanel onShare={addSummary} />
          </Suspense>
        </Modal>
      )}
    </>
  )
}

export function AssistantSettings(props: { view: ViewProps; mainKey: string; mainId: string }) {
  const display = useConversationDisplay()
  return (
    <section className="vb-assistant-settings" aria-label={t('助手与设备', 'Assistant and device')}>
      <CompanionSettings reduced={display?.motion === false} />
      <VoiceSettings />
      <DeviceSettings />
      {(platform === 'android' || platform === 'ios') && <PhoneHealth {...props} />}
      <AgentControlsSettings />
      {(platform === 'desktop' || platform === 'android') && (
        <Suspense>
          <UpdateSettings />
        </Suspense>
      )}
    </section>
  )
}
