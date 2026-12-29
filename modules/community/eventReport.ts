import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../../packages/contracts/server.ts'
import { timeZone, type EventReport, type EventResult, type EventTotals } from './model.ts'

export function eventTotals(db: DatabaseSync, id: string) {
  const event = db.prepare(`SELECT e.id,e.title,e.start,e.location,e.checkedIn,coalesce(sum(b.seats),0) AS registrations,
      count(c.userId) AS checkedAccounts,coalesce(sum(c.attendees),0) AS verifiedPeople
    FROM community_events e LEFT JOIN community_bookings b ON b.eventId=e.id
    LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
    WHERE e.id=? GROUP BY e.id`).get(id) as EventTotals | undefined
  if (!event) throw new UserError('活动不存在。', 404)
  return event
}

const finalPolls = `WITH visible AS (
  SELECT p.id,p.question,p.options,min(p.closesAt,coalesce(p.closedAt,p.closesAt)) AS endedAt
  FROM community_polls p
  JOIN chat_rooms r ON r.id=p.roomId AND r.kind='group' AND r.closed=0
  JOIN chat_members m ON m.roomId=p.roomId AND m.participantId=? AND m.kind='human'
    AND m.endSeq IS NULL AND m.startSeq<=p.messageSeq
  JOIN chat_messages msg ON msg.conversationId=p.roomId AND msg.seq=p.messageSeq AND msg.status='sent'
  WHERE p.eventId=? AND min(p.closesAt,coalesce(p.closedAt,p.closesAt))<=?
)`

function results(db: DatabaseSync, adminId: string, eventId: string, now: number) {
  const polls: EventResult[] = []
  const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN
    ('community_polls','community_votes','chat_rooms','chat_members','chat_messages')`).get()
  if (tables?.n !== 5) return { polls, voters: null }

  const rows = db.prepare(finalPolls + `
    SELECT p.id,p.question,p.options,p.endedAt,v.choice,count(v.userId) AS votes
    FROM visible p LEFT JOIN community_votes v ON v.pollId=p.id
    GROUP BY p.id,v.choice ORDER BY p.endedAt,p.id,v.choice`).all(adminId, eventId, now)
  for (const row of rows) {
    let poll = polls.at(-1)
    if (!poll || poll.id !== row.id) {
      const labels: string[] = JSON.parse(String(row.options))
      poll = { id: String(row.id), question: String(row.question), endedAt: Number(row.endedAt), voters: 0,
        options: labels.map(label => ({ label, votes: 0 })) }
      polls.push(poll)
    }
    if (row.choice !== null) {
      poll.options[Number(row.choice)].votes = Number(row.votes)
      poll.voters += Number(row.votes)
    }
  }
  if (!polls.length) return { polls, voters: null }
  const total = db.prepare(finalPolls + `
    SELECT count(DISTINCT v.userId) AS voters FROM visible p JOIN community_votes v ON v.pollId=p.id`)
    .get(adminId, eventId, now)!
  return { polls, voters: Number(total.voters) }
}

export function eventReport(db: DatabaseSync, eventId: string, adminId: string): EventReport {
  const event = eventTotals(db, eventId)
  const generatedAt = Date.now()
  if (event.start > generatedAt) throw new UserError('活动开场后可生成会后报告。', 409)
  const summary = { ...event, timeZone, ...results(db, adminId, eventId, generatedAt) }
  // Follow-up plans may quote poll results that are no longer visible after a group change.
  const revision = createHash('sha256').update(JSON.stringify(summary)).digest('hex')
  const saved = db.prepare('SELECT plan FROM community_event_plans WHERE eventId=? AND adminId=? AND revision=?')
    .get(eventId, adminId, revision)
  return { ...summary, generatedAt, revision, plan: saved ? String(saved.plan) : null }
}
