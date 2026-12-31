import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  personalReply, type PersonalIssue, type PersonalSession, type PersonalTurn,
} from '../../packages/client-runtime/personal'
import { TextConversation, ChatBubble } from './Conversation'
import { Button } from '../../packages/ui/controls'
import { RefreshCw } from '../../packages/ui/icons'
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
  const request = useRef<AbortController | null>(null)
  const last = turns.at(-1)
  const recipient = new URL(config.baseUrl).host
  const confirm = t('向自选模型发送个人对话 · ', 'Send this personal chat to ') + recipient

  useLayoutEffect(() => {
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])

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
    if (request.current) return
    const turn = retry ? last : { id: crypto.getRandomValues(new Uint32Array(4)).join('-'), prompt: draft.trim() }
    if (!turn?.prompt || turn.prompt.includes(secret)) return
    const action = retry ? undefined : appAction(turn.prompt, apps.current)
    if (action?.intent) {
      const source = { ...turn, localApp: true }
      setDraft('')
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

  return <TextConversation personal label={t('个人模式', 'Personal mode')}
    value={draft} change={setDraft} send={() => void send(false)} stop={stop} busy={busy}
    blocked={draft.includes(secret)} confirm={confirm} inputLabel={t('输入个人消息', 'Personal message')}
    placeholder={t('输入个人消息…', 'Write a personal message…')}
    actions={<span className="vb-direct-model" title={config.baseUrl}>{recipient} · {config.model}</span>}
    notice={<>
      {apps.modal}
      {apps.error && <p role="alert" className="vb-error">{apps.error}</p>}
      {unsaved && <p role="alert" className="vb-error">{t('无法保存到本机，最新记录仅保留到退出对话。',
        'Couldn’t save locally. Recent messages last until you leave this chat.')}</p>}
      {draft.includes(secret) && <p role="alert" className="vb-error">{t('请从消息中移除密钥。', 'Remove the API key from your message.')}</p>}
    </>}>
      <div className={last ? 'vb-direct-summary' : 'vb-conversation-empty'}>
        {!last && <Bloom />}
        <h2>{t('个人模式', 'Personal mode')}</h2>
        <p>{t('群聊和实例同步已暂停', 'Groups and server sync paused')}</p>
      </div>
      {turns.map(turn => (
        <Fragment key={turn.id}>
          <ChatBubble mine><span className="vb-plain" dir="auto">{turn.prompt}</span></ChatBubble>
          <ChatBubble agent who={config.model}>
            {turn.localApp ? !hidden && apps.reply(turn, turn.prompt, onDevelopment) : turn.answer ? (
              <ChecklistReply scope={scope} source={turn.id} text={turn.answer}>
                <p className="vb-plain" dir="auto">{turn.answer}</p>
              </ChecklistReply>
            ) : turn === last && busy ? (
                <>
                  <p className="vb-plain" dir="auto">{partial}</p>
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
          </ChatBubble>
        </Fragment>
      ))}
  </TextConversation>
}
