"use client"

import { Sparkles, UsersRound } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { jsonPost, type Participant, type ViewProps } from '../contracts/index.ts'

export type DirectoryProps = ViewProps & {
  people: Participant[]
  onClose: () => void
}

export function isMine(person: Participant, userId: string) {
  return person.kind === 'agent' && (person.ownerId === userId || person.id === 'agent:' + userId)
}

export function identity(person: Participant, { people, user }: DirectoryProps) {
  if (person.kind === 'agent') {
    if (isMine(person, user.id)) return person.name + ' · 我的助手'
    const owner = people.find(candidate => candidate.id === person.ownerId)
    if (owner) return person.name + ' · ' + owner.name + '的助手'
  }
  const sameName = people.some(other => other.name === person.name && other.id !== person.id)
  return sameName ? person.name + ' · ' + person.id : person.name
}

export function Avatar({ kind, name }: { kind: Participant['kind'] | 'group'; name: string }) {
  return (
    <span className="dir-avatar" data-kind={kind} aria-hidden="true">
      {kind === 'group' && <UsersRound size={21} />}
      {kind === 'agent' && <Sparkles size={18} />}
      {kind === 'human' && Array.from(name.trim())[0]}
    </span>
  )
}

export function Person({ person, directory }: { person: Participant; directory: DirectoryProps }) {
  return (
    <>
      <Avatar {...person} />
      <span className="dir-person">
        {identity(person, directory)}
        {person.kind === 'agent' && <span className="dir-ai">AI</span>}
      </span>
    </>
  )
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。'
}

export function usePost({ api, refresh }: ViewProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function post<T>(path: string, body: unknown, done: (result: T) => void) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api<T>(path, jsonPost(body))
      if (mounted.current) done(result)
      refresh()
    } catch (error) {
      if (mounted.current) setError(errorMessage(error))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return { post, busy, error, clearError: () => setError('') }
}
