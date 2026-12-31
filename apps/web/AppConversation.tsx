import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { ChatBubble, TextConversation } from './Conversation'
import { defaultAssistant } from '../../products/client'
import { Button, IconButton } from '../../packages/ui/controls'
import { ArrowLeft, Check, Clock3, Eye, LoaderCircle, MessageCircle } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { appIntent } from '../../packages/light-apps/guidance'
import './app-conversation.css'

export type AppTurn = {
  at: number
  request: string
  answer: string
  failed?: boolean
  running?: boolean
}

export function appFailure(issue: string) {
  if (/超时|timeout|network|网络|连接|中断/i.test(issue)) return t('连接中断了，重新发送就可以继续。', 'Connection interrupted. Send again to continue.')
  if (/登录|认证|密钥|权限|token|unauthorized/i.test(issue)) return t('请检查当前账号或模型的连接，再试一次。', 'Check your account or model connection and try again.')
  if (/额度|配额|上限|繁忙|quota|limit/i.test(issue)) return t('本次请求超出了可用额度，可以稍后重试或分步修改。', 'This request reached a limit. Try again later or split up the changes.')
  return t('这次试用没通过，我保留了上一版。可以换个说法再试。', 'This attempt failed the checks. Your previous work is safe. Try describing the change differently.')
}

export function AppConversation({ title, assistant, turns, draft, change, send, stop, busy, canSend, back, history,
  preview, save, saving, saveDisabled, updating, suggestions, notice, confirmation, extra, openSaved }: {
  title: string; assistant?: string; turns: AppTurn[]; draft: string; change: (value: string) => void
  send: () => void; stop: () => void; busy: boolean; canSend: boolean; back: () => void
  history?: () => void; preview?: ReactNode; save?: () => void; saving?: boolean; saveDisabled?: boolean; updating?: boolean
  suggestions?: ReactNode; notice?: ReactNode; confirmation: string; extra?: ReactNode; openSaved?: () => void
}) {
  const [expanded, expand] = useState(false)
  const name = assistant || defaultAssistant
  const show = expanded && !!preview
  const using = (!!openSaved || !!preview) && appIntent(draft, true) === 'use'
  function submit() {
    if (using) {
      change('')
      if (openSaved) openSaved()
      else expand(true)
      return
    }
    expand(false)
    send()
  }
  const toggle = () => expand(!show)
  useEffect(() => {
    function close(event: Event) {
      if (event.defaultPrevented || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (show) expand(false)
      else if (!saving) back()
    }
    window.addEventListener('value-brand-back', close, true)
    return () => window.removeEventListener('value-brand-back', close, true)
  }, [show, back, saving])
  const saveLabel = updating ? t('保存修改', 'Save changes') : t('保存到应用', 'Save to apps')
  return <section className="vb-app-conversation" data-preview={!!preview || undefined} data-expanded={show || undefined}>
    <header className="vb-app-toolbar">
      <IconButton aria-label={t('返回', 'Back')} disabled={saving} onClick={() => show ? expand(false) : back()}><ArrowLeft /></IconButton>
      <h1>{title}</h1>
      {history && <IconButton aria-label={t('版本记录', 'Version history')} onClick={history} disabled={busy}><Clock3 /></IconButton>}
      {preview && <Button className="vb-app-toggle" variant="ghost" onClick={toggle}>
        {show ? <MessageCircle /> : <Eye />}{show ? t('对话', 'Chat') : t('预览', 'Preview')}
      </Button>}
      {save && <Button variant="primary" onClick={save} disabled={busy || saving || saveDisabled} data-agent-confirm={saveLabel}>
        {saving ? <LoaderCircle className="vb-spin" /> : <Check />}{saveLabel}
      </Button>}
    </header>
    <div className="vb-app-panes">
      <TextConversation label={t('与', 'Chat with ') + name + t('的对话', '')} value={draft} change={change}
        send={submit} busy={busy} stop={stop} blocked={saving || (!using && !canSend)} maxLength={4000}
        confirm={using ? t('打开本机应用', 'Open local app') : confirmation}
        placeholder={t('和 ', 'Ask ') + name + t(' 聊聊…', ' anything…')} notice={notice} actions={extra}>
        {!turns.length && <ChatBubble agent who={name}>
          <span>{t('想做一个什么应用？告诉我你打算怎么用。', 'What would you like to make? Tell me how you plan to use it.')}</span>
          {suggestions && <div className="vb-prompts">{suggestions}</div>}
        </ChatBubble>}
        {turns.map((turn, index) => <Fragment key={turn.at + '-' + index}>
          <ChatBubble mine><span className="vb-plain" dir="auto">{turn.request}</span></ChatBubble>
          <ChatBubble agent who={name} at={turn.at}>
            <span role={turn.running ? 'status' : turn.failed && index === turns.length - 1 ? 'alert' : undefined}
              className={turn.running ? 'vb-working' : 'vb-plain'} dir="auto">{turn.answer}</span>
          </ChatBubble>
        </Fragment>)}
      </TextConversation>
      {preview && <aside className="vb-app-preview" aria-label={t('应用预览', 'App preview')}>{preview}</aside>}
    </div>
  </section>
}
