import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  personalReply, type PersonalIssue, type PersonalSession, type PersonalTurn,
} from '../../packages/client-runtime/personal'
import { Button, IconButton, Textarea } from '../../packages/ui/controls'
import { ArrowDown, ArrowUp, RefreshCw, Square } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import { ChecklistReply } from './LocalLists'
import { personalHost } from '../../packages/light-apps/widgets/client'
import { appAction, useInlineApps } from '../../packages/light-apps/widgets/inline'

type ChatTurn = PersonalTurn & { localApp?: boolean }

function issueText(issue: PersonalIssue) {
  const descriptions = {
    auth: t('模型认证失败，请在模型设置中检查密钥和权限。', 'Provider rejected the key. Check access in model settings.'),
    request: t('模型拒绝请求，请检查接口地址、模型名称或对话长度。', 'Provider rejected the request. Check the URL, model ID or chat length.'),
    limit: t('模型达到调用上限，请稍后重试。', 'Provider rate limit reached. Retry later.'),
    network: t('无法连接自选模型，请检查网络、接口地址和供应商的跨域许可后重试。',
      'Model unavailable. Check your connection, API address and the provider’s CORS settings, then retry.'),
    response: t('模型回复中断或格式异常，请检查接口类型后重试。', 'Incomplete model reply. Check the API type and retry.'),
    timeout: t('自选模型响应超时，请重试。', 'Model timed out. Retry the message.'),
    stopped: t('回复已停止', 'Reply stopped'),
  }
  return descriptions[issue]
}

export function PersonalChat({ config, secret, historyKey, turns: initial, scope, onBuild, onDevelopment, hidden }: PersonalSession & {
  scope: string; onBuild: (prompt: string) => void; onDevelopment: (id: string) => void; hidden: boolean
}) {
  const [turns, setTurns] = useState<ChatTurn[]>(initial)
  const host = useMemo(() => personalHost(scope, { config, secret, turns: [] }), [scope, config, secret])
  const apps = useInlineApps(host, historyKey ?? scope, turns)
  const [draft, setDraft] = useState('')
  const [partial, setPartial] = useState('')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<PersonalIssue>()
  const [unsaved, setUnsaved] = useState(!historyKey)
  const saved = useRef(initial)
  const [paused, pause] = useState(false)
  const request = useRef<AbortController | null>(null)
  const composing = useRef(false)
  const feed = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const last = turns.at(-1)
  const recipient = new URL(config.baseUrl).host
  const confirm = t('向自选模型发送个人对话 · ', 'Send this personal chat to ') + recipient

  useLayoutEffect(() => {
    if (!window.matchMedia('(pointer: coarse)').matches) input.current?.focus()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])
  useLayoutEffect(() => {
    const list = feed.current
    if (!list || paused || hidden) return
    const scroll = () => { list.scrollTop = list.scrollHeight }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(list.firstElementChild!)
    return () => observer.disconnect()
  }, [turns, paused, partial, busy, hidden])

  function save(next: ChatTurn[]) {
    setTurns(next)
    if (!historyKey) return
    try {
      // Another window may have cleared or continued this chat while a reply was coming in.
      if ((localStorage.getItem(historyKey) ?? '[]') !== JSON.stringify(saved.current)) {
        setUnsaved(true)
        return
      }
      localStorage.setItem(historyKey, JSON.stringify(next))
      saved.current = next
      setUnsaved(false)
    } catch {
      setUnsaved(true)
    }
  }
  function stop() {
    request.current?.abort()
    request.current = null
    setIssue('stopped')
    setBusy(false)
    setPartial('')
  }
  async function send(retry: boolean) {
    if (request.current || composing.current) return
    const turn = retry ? last : { id: crypto.getRandomValues(new Uint32Array(4)).join('-'), prompt: draft.trim() }
    if (!turn?.prompt || turn.prompt.includes(secret)) return
    const action = retry ? undefined : appAction(turn.prompt, apps.current)
    if (action?.intent) {
      const source = { ...turn, localApp: true }
      setDraft('')
      pause(false)
      setIssue(undefined)
      save([...turns, source])
      await apps.accept(source, action.intent, turn.prompt)
      return
    }
    if (action?.editor !== undefined) {
      onBuild(action.editor)
      setDraft('')
      return
    }
    const controller = new AbortController()
    request.current = controller
    const pending = retry ? turns : [...turns, turn]
    if (!retry) setDraft('')
    pause(false)
    setBusy(true)
    setIssue(undefined)
    save(pending)
    const result = await personalReply(config, secret, pending.filter(item => !item.localApp), controller.signal, text => {
      if (request.current === controller) setPartial(text)
    })
    if (request.current !== controller) return
    request.current = null
    setBusy(false)
    setPartial('')
    if ('issue' in result) setIssue(result.issue)
    else save([...pending.slice(0, -1), { ...turn, answer: result.answer }])
  }

  return (
    <section className="vb-chat" aria-label={t('个人模式', 'Personal mode')}>
      <div className="vb-feed" ref={feed} tabIndex={0}
        onScroll={({ currentTarget }) => pause(currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop > 24)}>
        <div className="vb-flow">
          <div className={last ? 'vb-direct-summary' : 'vb-conversation-empty'}>
            {!last && <Bloom />}
            <h2>{t('个人模式', 'Personal mode')}</h2>
            <p>{t('群聊和实例同步已暂停', 'Groups and server sync paused')}</p>
          </div>
          {turns.map(turn => (
            <Fragment key={turn.id}>
              <article className="vb-message vb-owner">
                <p className="vb-bubble vb-plain" dir="auto">{turn.prompt}</p>
              </article>
              <article className="vb-message">
                <div className="vb-byline"><Bloom /><strong>{config.model}</strong></div>
                {turn.localApp ? !hidden && apps.reply(turn, turn.prompt, onDevelopment) : turn.answer ? (
                  <ChecklistReply scope={scope} source={turn.id} text={turn.answer}>
                    <p className="vb-bubble vb-plain" dir="auto">{turn.answer}</p>
                  </ChecklistReply>
                ) : turn === last && busy ? (
                    <>
                      <p className="vb-bubble vb-plain" dir="auto">{partial}</p>
                      <span className="vb-working" role="status">{t('正在回复…', 'Replying…')}</span>
                    </>
                  ) : (
                    <>
                      <p role="status" className="vb-muted">
                        {turn === last && issue ? issueText(issue) : t('回复未完成', 'Reply interrupted')}
                      </p>
                      {turn === last && (
                        <Button data-agent-confirm={confirm} onClick={() => { void send(true) }}>
                          <RefreshCw />{t('重试消息', 'Retry message')}
                        </Button>
                      )}
                    </>
                  )}
              </article>
            </Fragment>
          ))}
        </div>
      </div>
      <div className="vb-dock">
        {apps.error && <p role="alert" className="vb-error">{apps.error}</p>}
        {paused && <Button className="vb-latest" onClick={() => pause(false)}><ArrowDown />{t('回到最新', 'Jump to latest')}</Button>}
        {unsaved && (
          <p role="alert" className="vb-error">
            {t('无法保存到本机，最新记录仅保留到退出对话。', 'Couldn’t save locally. Recent messages last until you leave this chat.')}
          </p>
        )}
        {draft.includes(secret) && <p role="alert" className="vb-error">{t('请从消息中移除密钥。', 'Remove the API key from your message.')}</p>}
        <form className="vb-compose vb-compose-box" onSubmit={event => {
          event.preventDefault()
          void send(false)
        }}>
          <Textarea ref={input} autoResize rows={1} aria-label={t('输入个人消息', 'Personal message')}
            placeholder={t('输入个人消息…', 'Write a personal message…')} value={draft} onValueChange={setDraft}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.defaultPrevented) return
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
              if (!event.ctrlKey && !event.metaKey && window.matchMedia('(pointer: coarse)').matches) return
              event.preventDefault()
              if (!event.repeat) event.currentTarget.form?.requestSubmit()
            }}
          />
          <div className="vb-composer-actions">
            <span className="vb-direct-model" title={config.baseUrl}>{recipient} · {config.model}</span>
            {busy ? (
              <IconButton key="stop" className="vb-submit" aria-label={t('停止回复', 'Stop reply')} onClick={stop}><Square /></IconButton>
            ) : (
              <IconButton key="send" className="vb-submit" type="submit" aria-label={t('发送消息', 'Send message')}
                data-agent-confirm={confirm} disabled={!draft.trim() || draft.includes(secret)}><ArrowUp /></IconButton>
            )}
          </div>
        </form>
      </div>
    </section>
  )
}
