export type SpaceItem = { id: string; text: string; checked: boolean }

// POST /api/light-apps/spaces/:id/items. A new invitation gives the member a new grant.
export type SpaceItemChange =
  | { op: 'add'; item: SpaceItem }
  | { op: 'check'; itemId: string; checked: boolean }
  | { op: 'rename'; itemId: string; text: string }
  | { op: 'remove'; itemId: string }

export type SpaceItemCommand = {
  requestId: string
  version: number
  itemGrant: string
  change: SpaceItemChange
}

// Private, authenticated pipe. Content is canonical UTF-8 JSON from the existing validators.
// A null edit is only eligible for replay against an existing receipt.
export type SpaceMutation =
  | { op: 'create'; spaceId: string; requestId: string; kind: 'list' | 'widget'; title: string;
      html: string | null; content: string; hash: string; bytes: number; now: number }
  | { op: 'edit'; spaceId: string; requestId: string; kind: 'list' | 'widget'; version: number;
      content: string | null; hash: string; itemGrant?: string }
  | { op: 'invite'; spaceId: string; requestId: string; recipientId: string; role: 'viewer' | 'editor';
      inviteId: string; bytes: number }
  | { op: 'accept' | 'decline'; inviteId: string }
  | { op: 'revoke'; spaceId: string; inviteId: string }
  | { op: 'remove'; spaceId: string; userId: string }
  | { op: 'delete'; spaceId: string }

export type SpaceWriteRequest = {
  id: number
  instanceId: string
  userId: string
  sessionId: string
  command: SpaceMutation
}

export type SpaceWriteReply =
  | { id: number; status: 200; spaceId: string }
  | { id: number; status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503; error: string }
