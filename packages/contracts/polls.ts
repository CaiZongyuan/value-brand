export type PollSpec = {
  question: string
  options: string[]
  minutes: number
  eventId?: string
}

export type PollDraft = PollSpec & { id: string; createdAt: number }

export type Poll = PollSpec & {
  id: string
  roomId: string
  messageId: string
  creatorId: string
  closesAt: number
  closed: boolean
  counts: number[]
  myChoice: number | null
  myVersion: number
  canClose: boolean
  eligible: boolean
}
