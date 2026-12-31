import { expect, test, vi } from 'vitest'
import type { Api, Draft, Message } from '../contracts/index.ts'
import { acceptedMessage } from './receipt.ts'

const draft: Draft = {
  clientMessageId: 'original', text: '请核对', replyTo: 'previous',
  execution: { deviceId: 'phone', allowHandoff: false },
  attachments: [{ id: 'image', name: '行程.jpg', mime: 'image/jpeg', size: 1024 }],
}
const message: Message = {
  id: 'accepted', conversationId: 'main', sender: { kind: 'human', name: 'A', id: 'a' },
  seq: 18, version: 1, createdAt: 10, status: 'sent', mentions: [],
  text: draft.text, replyTo: draft.replyTo, execution: draft.execution, attachments: draft.attachments,
}

test('receipt recovery sends just the pending ID and checks the sender, attachments and original target', async () => {
  const request = vi.fn(async (_path: string, _init?: RequestInit): Promise<Message | null> => message)
  const signal = new AbortController().signal
  const check = (original: Draft = draft) => acceptedMessage(request as Api, 'main', 'a', original, signal)
  expect(await check()).toEqual(message)
  expect(request).toHaveBeenCalledWith('/api/conversations/main/message-receipt', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ clientMessageId: draft.clientMessageId }),
  }))
  request.mockResolvedValueOnce(null)
  expect(await check()).toBeUndefined()
  request.mockResolvedValueOnce({ ...message, sender: { ...message.sender, id: 'b' } })
  expect(await check()).toBeUndefined()
  expect(await check({ ...draft, attachments: [] })).toBeUndefined()
  expect(await check({ ...draft, execution: { deviceId: 'phone', allowHandoff: true } })).toBeUndefined()
  expect(await check({ ...draft, text: '新草稿' })).toBeUndefined()
})

test('a late receipt cannot confirm a draft after switching pages or accounts', async () => {
  const controller = new AbortController()
  const request: Api = async <T>() => message as T
  const result = acceptedMessage(request, 'main', 'a', draft, controller.signal)
  controller.abort()
  expect(await result).toBeUndefined()
})
