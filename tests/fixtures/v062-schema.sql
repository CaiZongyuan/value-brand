-- Value Brand v0.6.2 SQLite schema fixture (56 tables, 29 indexes, 2 triggers)
-- Pure DDL only; zero user or seed data.

-- Instance
CREATE TABLE instance (
  id TEXT PRIMARY KEY
);

-- Authentication (Better Auth + local auth extensions)
CREATE TABLE auth_local (
  id INTEGER PRIMARY KEY,
  secret TEXT,
  demo INTEGER
);

CREATE TABLE "auth_user" (
  "id" text not null primary key,
  "name" text not null,
  "email" text not null unique,
  "emailVerified" integer not null,
  "image" text,
  "createdAt" date not null,
  "updatedAt" date not null,
  "role" text not null
);

CREATE TABLE "auth_account" (
  "id" text not null primary key,
  "accountId" text not null,
  "providerId" text not null,
  "userId" text not null references "auth_user" ("id") on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "scope" text,
  "password" text,
  "createdAt" date not null,
  "updatedAt" date not null
);

CREATE TABLE "auth_session" (
  "id" text not null primary key,
  "expiresAt" date not null,
  "token" text not null unique,
  "createdAt" date not null,
  "updatedAt" date not null,
  "ipAddress" text,
  "userAgent" text,
  "userId" text not null references "auth_user" ("id") on delete cascade
);

CREATE TABLE "auth_verification" (
  "id" text not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expiresAt" date not null,
  "createdAt" date not null,
  "updatedAt" date not null
);

CREATE TABLE auth_outbox (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  PRIMARY KEY (user_id, session_id)
) WITHOUT ROWID;

CREATE TABLE auth_changes (
  user_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (user_id, seq)
) WITHOUT ROWID;

CREATE TABLE auth_member_invites (
  id TEXT PRIMARY KEY,
  instanceId TEXT NOT NULL,
  createdBy TEXT NOT NULL,
  codeHash TEXT NOT NULL UNIQUE,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  revokedAt INTEGER,
  claimedAt INTEGER,
  claimedBy TEXT,
  claimRequestId TEXT
);

CREATE TABLE auth_registration_settings (
  instanceId TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'invite' CHECK(mode IN ('invite','open')),
  version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE auth_registrations (
  requestId TEXT PRIMARY KEY,
  userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE
);

-- Messaging & chat
CREATE TABLE chat_rooms (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  ownerId TEXT NOT NULL,
  uniqueKey TEXT UNIQUE,
  updatedAt INTEGER NOT NULL,
  audienceVersion INTEGER NOT NULL DEFAULT 1,
  lastSeq INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE chat_context (
  roomId TEXT PRIMARY KEY REFERENCES chat_rooms,
  historyLimit INTEGER NOT NULL,
  memoryEnabled INTEGER NOT NULL,
  afterSeq INTEGER NOT NULL,
  version INTEGER NOT NULL
);

CREATE TABLE chat_members (
  roomId TEXT NOT NULL REFERENCES chat_rooms,
  participantId TEXT NOT NULL,
  kind TEXT NOT NULL,
  startSeq INTEGER NOT NULL,
  endSeq INTEGER,
  readSeq INTEGER NOT NULL
);

CREATE TABLE chat_invitations (
  id TEXT PRIMARY KEY,
  conversationId TEXT NOT NULL REFERENCES chat_rooms,
  participantId TEXT NOT NULL,
  recipientId TEXT,
  inviter TEXT NOT NULL,
  inviterId TEXT NOT NULL,
  actorId TEXT NOT NULL,
  status TEXT NOT NULL,
  expiresAt INTEGER NOT NULL
);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  conversationId TEXT NOT NULL REFERENCES chat_rooms,
  seq INTEGER NOT NULL,
  senderId TEXT NOT NULL,
  sender TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  mentions TEXT NOT NULL,
  attachments TEXT NOT NULL,
  replyTo TEXT REFERENCES chat_messages,
  runId TEXT UNIQUE,
  clientId TEXT,
  fingerprint TEXT,
  voiceCall INTEGER NOT NULL DEFAULT 0,
  UNIQUE(conversationId,seq),
  UNIQUE(conversationId,senderId,clientId)
);

CREATE TABLE chat_execution (
  sourceId TEXT PRIMARY KEY REFERENCES chat_messages,
  deviceId TEXT NOT NULL,
  allowHandoff INTEGER NOT NULL
);

CREATE TABLE attachment_access (
  attachment_id TEXT,
  user_id TEXT,
  room_id TEXT,
  PRIMARY KEY(attachment_id,user_id,room_id)
);

CREATE TABLE chat_runs (
  id TEXT PRIMARY KEY,
  roomId TEXT NOT NULL REFERENCES chat_rooms,
  requesterId TEXT NOT NULL,
  agentId TEXT NOT NULL,
  sourceId TEXT NOT NULL REFERENCES chat_messages,
  replyId TEXT NOT NULL UNIQUE REFERENCES chat_messages,
  audienceVersion INTEGER NOT NULL,
  status TEXT NOT NULL,
  retryOf TEXT REFERENCES chat_runs,
  historyIds TEXT,
  claim TEXT,
  contextPolicy TEXT
);

CREATE TABLE chat_tool_steps (
  runId TEXT NOT NULL REFERENCES chat_runs,
  taskId INTEGER NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY(runId,taskId)
);

CREATE TABLE chat_group_proposals (
  id TEXT PRIMARY KEY REFERENCES chat_runs,
  roomId TEXT NOT NULL REFERENCES chat_rooms,
  ownerId TEXT NOT NULL,
  title TEXT NOT NULL,
  members TEXT NOT NULL,
  firstMessage TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  status TEXT NOT NULL,
  groupId TEXT REFERENCES chat_rooms
);

CREATE TABLE chat_collaborations (
  rootId TEXT PRIMARY KEY REFERENCES chat_runs,
  summaryId TEXT NOT NULL UNIQUE REFERENCES chat_runs,
  CHECK (rootId <> summaryId)
);

CREATE TABLE chat_commands (
  actorId TEXT NOT NULL,
  action TEXT NOT NULL,
  requestId TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  resultId TEXT NOT NULL,
  PRIMARY KEY(actorId,action,requestId)
);

-- Agent & model gateway
CREATE TABLE agent_device_steps (
  runId TEXT NOT NULL,
  step TEXT NOT NULL,
  result TEXT,
  PRIMARY KEY(runId,step)
);

CREATE TABLE agent_runs (
  runId TEXT PRIMARY KEY,
  requester TEXT NOT NULL,
  subject TEXT NOT NULL,
  mode TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  binding TEXT NOT NULL,
  progress TEXT NOT NULL
);

CREATE TABLE agent_round_content (
  runId TEXT NOT NULL,
  position INTEGER NOT NULL,
  request BLOB NOT NULL,
  response BLOB,
  thinking TEXT,
  PRIMARY KEY(runId,position)
);

CREATE TABLE agent_preferences (
  userId TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  reasoning TEXT NOT NULL
);

CREATE TABLE agent_policies (
  subject TEXT PRIMARY KEY,
  policy TEXT NOT NULL
);

CREATE TABLE agent_policy_changes (
  operationId TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  actor TEXT NOT NULL,
  mode TEXT NOT NULL,
  request TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  result TEXT
);

CREATE TABLE agent_model_calls (
  id INTEGER PRIMARY KEY,
  runId TEXT NOT NULL,
  subject TEXT NOT NULL,
  period TEXT NOT NULL,
  version INTEGER NOT NULL,
  startedAt INTEGER NOT NULL,
  turn TEXT NOT NULL,
  state TEXT NOT NULL,
  reserved INTEGER NOT NULL,
  inputTokens INTEGER,
  outputTokens INTEGER,
  totalTokens INTEGER,
  costMicros INTEGER,
  reservedMicros INTEGER NOT NULL DEFAULT 0,
  pricing TEXT
);

-- Devices
CREATE TABLE device_registrations (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  sessionId TEXT UNIQUE NOT NULL REFERENCES auth_session(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  tools TEXT NOT NULL,
  lastSeen INTEGER NOT NULL,
  presence TEXT NOT NULL,
  localOnly INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE device_dispatch (
  runId TEXT PRIMARY KEY,
  deviceId TEXT NOT NULL,
  state TEXT NOT NULL,
  receipt TEXT
);

-- Files
CREATE TABLE files_attachments (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  generation TEXT UNIQUE,
  storage TEXT NOT NULL DEFAULT 'sqlite',
  digest TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'ready',
  due_at INTEGER DEFAULT 0
);

-- Membership
CREATE TABLE membership_policy (
  id INTEGER PRIMARY KEY CHECK(id=1),
  policy TEXT NOT NULL
);

CREATE TABLE membership_users (
  userId TEXT PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'free',
  expiresAt INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  enrolled INTEGER NOT NULL DEFAULT 1,
  pending TEXT
);

CREATE TABLE membership_operations (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  request TEXT NOT NULL,
  result TEXT NOT NULL
);

-- New API gateway
CREATE TABLE new_api_accounts (
  subject TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  user_id INTEGER UNIQUE,
  secrets BLOB NOT NULL,
  token_id INTEGER,
  models TEXT NOT NULL DEFAULT '',
  current_operation TEXT
);

CREATE TABLE new_api_operations (
  operation_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL REFERENCES new_api_accounts(subject),
  policy TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'pending',
  started_at INTEGER NOT NULL,
  quota_before INTEGER,
  request_id TEXT,
  completed_at INTEGER
);

CREATE TABLE new_api_catalog (
  origin TEXT PRIMARY KEY,
  autoSync INTEGER NOT NULL,
  preferred TEXT,
  models TEXT,
  syncedAt INTEGER
);

CREATE TABLE new_api_channel_operations (
  operation TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  channel_id INTEGER,
  phase TEXT NOT NULL,
  expected TEXT NOT NULL
);

-- Personal
CREATE TABLE personal_entries (
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(owner, kind, id)
);

CREATE TABLE personal_requests (
  owner TEXT NOT NULL,
  request TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY(owner, request)
);

-- Community
CREATE TABLE community_members (
  userId TEXT PRIMARY KEY,
  groupName TEXT NOT NULL,
  advisorId TEXT,
  version INTEGER NOT NULL
);

CREATE TABLE community_assistants (
  scope TEXT NOT NULL,
  target TEXT NOT NULL,
  assistant TEXT NOT NULL,
  tone TEXT NOT NULL,
  instructions TEXT NOT NULL,
  groups TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(scope, target)
);

CREATE TABLE community_usage (
  runId TEXT PRIMARY KEY,
  finishedAt INTEGER NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  inputTokens INTEGER,
  outputTokens INTEGER,
  totalTokens INTEGER,
  cost REAL
);

CREATE TABLE community_entries (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL,
  groupName TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE community_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  start INTEGER NOT NULL,
  location TEXT NOT NULL,
  description TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity > 0),
  checkedIn INTEGER CHECK(checkedIn >= 0),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE community_bookings (
  eventId TEXT REFERENCES community_events(id),
  userId TEXT,
  seats INTEGER NOT NULL CHECK(seats >= 0),
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(eventId, userId)
);

CREATE TABLE community_checkins (
  eventId TEXT NOT NULL,
  userId TEXT NOT NULL,
  attendees INTEGER NOT NULL DEFAULT 1 CHECK(attendees > 0),
  adminId TEXT NOT NULL,
  checkedAt INTEGER NOT NULL,
  PRIMARY KEY(eventId, userId),
  FOREIGN KEY(eventId, userId) REFERENCES community_bookings(eventId, userId)
);

CREATE TABLE community_event_plans (
  eventId TEXT NOT NULL REFERENCES community_events(id),
  adminId TEXT NOT NULL,
  revision TEXT NOT NULL,
  plan TEXT NOT NULL,
  confirmedAt INTEGER NOT NULL,
  PRIMARY KEY(eventId, adminId, revision)
);

CREATE TABLE community_requests (
  id TEXT PRIMARY KEY,
  memberId TEXT NOT NULL,
  advisorId TEXT NOT NULL,
  share TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  roomId TEXT,
  status TEXT NOT NULL DEFAULT '待接手',
  version INTEGER NOT NULL DEFAULT 1,
  draft TEXT
);

CREATE TABLE community_replies (
  requestId TEXT REFERENCES community_requests(id),
  version INTEGER,
  text TEXT NOT NULL,
  confirmedAt INTEGER NOT NULL,
  sentAt INTEGER,
  PRIMARY KEY(requestId, version)
);

CREATE TABLE community_poll_drafts (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  runId TEXT NOT NULL,
  spec TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner,runId,spec)
);

CREATE TABLE community_polls (
  id TEXT PRIMARY KEY,
  roomId TEXT NOT NULL,
  messageSeq INTEGER NOT NULL,
  messageId TEXT NOT NULL UNIQUE,
  creatorId TEXT NOT NULL,
  requestId TEXT NOT NULL,
  request TEXT NOT NULL,
  eventId TEXT,
  question TEXT NOT NULL,
  options TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  closesAt INTEGER NOT NULL,
  closedAt INTEGER,
  wakeAt INTEGER,
  UNIQUE(creatorId,requestId)
);

CREATE TABLE community_votes (
  pollId TEXT NOT NULL REFERENCES community_polls(id),
  userId TEXT NOT NULL,
  choice INTEGER NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(pollId,userId)
);

CREATE TABLE community_vote_receipts (
  pollId TEXT NOT NULL REFERENCES community_polls(id),
  userId TEXT NOT NULL,
  requestId TEXT NOT NULL,
  choice INTEGER NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(pollId,userId,requestId)
);

-- Indexes
CREATE INDEX agent_active_by_subject ON agent_model_calls(subject) WHERE state='reserved';
CREATE INDEX agent_by_month ON agent_model_calls(subject,period);
CREATE INDEX agent_by_run ON agent_model_calls(runId);
CREATE INDEX agent_by_start ON agent_model_calls(subject,startedAt);
CREATE UNIQUE INDEX agent_pending_change ON agent_policy_changes(subject) WHERE result IS NULL;
CREATE INDEX "auth_account_userId_idx" on "auth_account" ("userId");
CREATE INDEX auth_outbox_due ON auth_outbox (retry_at);
CREATE INDEX "auth_session_userId_idx" on "auth_session" ("userId");
CREATE INDEX "auth_verification_identifier_idx" on "auth_verification" ("identifier");
CREATE UNIQUE INDEX chat_active ON chat_members(roomId,participantId) WHERE endSeq IS NULL;
CREATE INDEX chat_inbox ON chat_members(participantId) WHERE endSeq IS NULL;
CREATE UNIQUE INDEX chat_pending ON chat_invitations(conversationId,participantId) WHERE status='pending';
CREATE INDEX chat_proposals_by_room ON chat_group_proposals(roomId,ownerId);
CREATE INDEX chat_queue ON chat_runs(status,roomId,agentId);
CREATE UNIQUE INDEX chat_wake ON chat_runs(sourceId,agentId) WHERE retryOf IS NULL;
CREATE INDEX community_event_start ON community_events(start);
CREATE INDEX community_poll_event ON community_polls(eventId) WHERE eventId IS NOT NULL;
CREATE INDEX community_poll_room ON community_polls(roomId,messageSeq);
CREATE INDEX community_poll_wake ON community_polls(wakeAt) WHERE wakeAt IS NOT NULL;
CREATE INDEX community_usage_finished ON community_usage(finishedAt);
CREATE INDEX device_owner ON device_registrations(userId);
CREATE INDEX files_due ON files_attachments(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX files_owner ON files_attachments(owner_id, size);
CREATE INDEX new_api_channel_history ON new_api_channel_operations(channel_id);
CREATE INDEX new_api_daily ON new_api_operations(subject,json_extract(policy,'$.day')) WHERE phase='done' AND operation_id LIKE 'member/%';
CREATE INDEX new_api_pending ON new_api_operations(subject) WHERE phase IN ('issuing','adjusting');
CREATE INDEX personal_due ON personal_entries(kind, json_extract(data,'$.next'));
CREATE INDEX personal_retry ON personal_entries(kind, json_extract(data,'$.retryAt'));
CREATE UNIQUE INDEX personal_slot ON personal_entries(owner, json_extract(data,'$.planId'), json_extract(data,'$.scheduled')) WHERE kind='run' AND json_extract(data,'$.manual')=0;

-- Triggers
CREATE TRIGGER auth_change_pending AFTER INSERT ON auth_changes BEGIN
  INSERT INTO auth_outbox (user_id, seq) VALUES (NEW.user_id, NEW.seq)
  ON CONFLICT (user_id, session_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER auth_session_removed AFTER DELETE ON auth_session BEGIN
  INSERT OR IGNORE INTO auth_outbox (user_id, session_id, expires_at)
  VALUES (OLD.userId, OLD.id, (unixepoch() + 90) * 1000);
END;
