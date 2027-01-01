"use client"

import { InputClear, InputGroup } from '@ui-sdk/react/input'
import { useEffect, useRef, useState } from 'react'
import { jsonPost, type Conversation, type Participant, type ViewProps } from '../contracts/index.ts'
import { Button, Input } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { Search, Sparkles, UsersRound, X } from '../ui/icons.tsx'

export type DirectoryProps = ViewProps & {
  people: Participant[]
  onClose: () => void
}

export function roomsForUser(rooms: Conversation[], userId: string) {
  return rooms.filter(room => room.members.some(member => member.kind === 'human' && member.id === userId))
}

export function isMine(person: Participant, userId: string) {
  return person.kind === 'agent' && (person.ownerId === userId || person.id === 'agent:' + userId)
}

export function identity(person: Participant, { people, user }: Pick<DirectoryProps, 'people' | 'user'>) {
  if (person.kind === 'agent') {
    if (isMine(person, user.id)) return person.name + t(' · 我的助手', ' · My assistant')
    const owner = people.find(candidate => candidate.id === person.ownerId)
    if (owner) {
      const duplicate = people.some(other => other.kind === 'human' && other.name === owner.name && other.id !== owner.id)
      const label = person.name + ' · ' + owner.name + t('的助手', '’s assistant')
      return duplicate ? label + ' · ' + person.id : label
    }
  }
  const sameName = people.some(other => other.name === person.name && other.id !== person.id)
  return sameName ? person.name + ' · ' + person.id : person.name
}

export function memberCount(count: number) {
  const number = count.toLocaleString(getLocale())
  return t(number + ' 位成员', number + (count === 1 ? ' member' : ' members'))
}

export function Avatar({ kind, name }: { kind: Participant['kind'] | 'group'; name: string }) {
  const initial = Array.from(name.trim())[0]
  const tone = Array.from(name.trim()).reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 5
  return (
    <span className="dir-avatar" data-kind={kind} data-tone={tone} data-ui-round="" aria-hidden="true">
      {kind === 'group' && <><UsersRound className="dir-avatar-icon" size={20} /><span className="dir-avatar-initial">{initial}</span></>}
      {kind === 'agent' && <Sparkles size={20} />}
      {kind === 'human' && initial}
    </span>
  )
}

export function Person({ person, directory }: { person: Participant; directory: DirectoryProps }) {
  return (
    <>
      <Avatar {...person} />
      <span className="dir-person">
        {identity(person, directory)}
        {person.kind === 'agent' && <span className="dir-ai" data-ui-round="">AI</span>}
      </span>
    </>
  )
}

export function matches(text: string, query: string) {
  return text.toLocaleLowerCase(getLocale()).includes(query.trim().toLocaleLowerCase(getLocale()))
}

export function SearchField({ label, value, onChange }: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <InputGroup className="dir-search">
      <Search aria-hidden="true" size={16} />
      <Input type="search" autoComplete="off" aria-label={label} placeholder={label} value={value}
        onValueChange={onChange} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault()
        }} />
      <InputClear data-ui-button="ghost" data-ui-icon="" aria-label={t('清空搜索', 'Clear search')}>
        <X aria-hidden="true" size={16} />
      </InputClear>
    </InputGroup>
  )
}

function errorMessage(error: Error) {
  if (error.name === 'TimeoutError') return t('连接超时，请重试。', 'The request timed out. Try again.')
  if (getLocale() === 'zh-CN' && error.message) return error.message
  const status = 'status' in error ? error.status : undefined
  switch (status) {
    case 0: return t('连接中断，请检查网络后重试。', 'Connection lost. Check your network and try again.')
    case 403: return t('权限已变更，请重新加载。', 'Access changed. Reload to see what’s available.')
    case 404: return t('内容已不可用。', 'This item is no longer available.')
    case 409: return t('状态已变更，请重新核对。', 'This item changed. Check its latest status and try again.')
    default: return t('操作失败，请重试。', 'Something went wrong. Try again.')
  }
}

type Resource<T> = { data?: T; failure?: Error }

export function useResource<T>({ api, revision }: Pick<ViewProps, 'api' | 'revision'>, path: string | null) {
  const [resource, setResource] = useState<Resource<T>>({})
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!path) {
      setResource({})
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    api<T>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }).then(data => {
      if (!signal.aborted) setResource({ data })
    }).catch(reason => {
      if (signal.aborted) return
      const failure = reason instanceof Error ? reason : new Error()
      const status = 'status' in failure ? failure.status : undefined
      const revoked = status === 401 || status === 403 || status === 404 || status === 410
      setResource(previous => ({ data: revoked ? undefined : previous.data, failure }))
    })
    return () => controller.abort()
  }, [api, path, revision, retry])

  function reload() {
    setResource(previous => ({ data: previous.data }))
    setRetry(value => value + 1)
  }
  return { ...resource, reload }
}

export function LoadNotice({ data, failure, reload }: Resource<unknown> & { reload: () => void }) {
  if (failure) return (
    <div className="dir-error" role="alert">
      {errorMessage(failure)}
      <Button onClick={reload}>{t('重新加载', 'Reload')}</Button>
    </div>
  )
  return data === undefined ? <p className="dir-note dir-empty" role="status">{t('正在加载…', 'Loading…')}</p> : null
}

export function focusOnMount(element: HTMLElement | null) {
  element?.focus()
}

export function ActionError({ error }: { error?: string }) {
  if (!error) return null
  return <p className="dir-error" role="alert" tabIndex={-1} ref={focusOnMount}>{error}</p>
}

export function useRequestId() {
  const request = useRef<{ key: string; id: string } | null>(null)
  function requestId(payload: unknown) {
    const key = JSON.stringify(payload)
    if (request.current?.key !== key) {
      request.current = { key, id: crypto.getRandomValues(new Uint32Array(4)).join('-') }
    }
    return request.current.id
  }
  return { requestId, resetRequest: () => { request.current = null } }
}

export function usePost({ api, refresh }: ViewProps) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error>()
  const mounted = useRef(true)
  const inFlight = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function post<T>(path: string, body: unknown, done: (result: T) => void) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure(undefined)
    try {
      const result = await api<T>(path, jsonPost(body))
      if (mounted.current) done(result)
      refresh()
    } catch (error) {
      if (!mounted.current) return
      setFailure(error instanceof Error ? error : new Error())
      if (error instanceof Error && 'status' in error && error.status === 409) refresh()
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return { post, busy, error: failure && errorMessage(failure), clearError: () => setFailure(undefined) }
}
