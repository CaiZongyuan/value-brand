import { jsonPost, type Api, type Draft, type Message } from '../contracts/index.ts'

// A matching lookup is evidence of a prior acceptance, never permission to submit a new message.
export async function acceptedMessage(
  api: Api,
  roomId: string,
  userId: string,
  draft: Draft,
  signal: AbortSignal,
): Promise<Message | undefined> {
  const message = await api<Message | null>('/api/conversations/' + encodeURIComponent(roomId) + '/message-receipt', {
    ...jsonPost({ clientMessageId: draft.clientMessageId }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (signal.aborted || !message || message.conversationId !== roomId || message.status !== 'sent' ||
      message.sender.kind !== 'human' || message.sender.id !== userId) return
  if (message.text !== draft.text.trim() || message.replyTo !== draft.replyTo || message.voiceCall !== draft.voiceCall ||
      message.execution?.deviceId !== draft.execution?.deviceId ||
      message.execution?.allowHandoff !== draft.execution?.allowHandoff) return
  const mentions = draft.mentions ?? []
  const attachments = draft.attachments ?? []
  if (message.mentions.length !== mentions.length || mentions.some((id, i) => id !== message.mentions[i])) return
  if ((message.attachments?.length ?? 0) !== attachments.length ||
      attachments.some((file, i) => file.id !== message.attachments?.[i].id)) return
  return message
}
