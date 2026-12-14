import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SqliteClient } from '../sqlite-client.js';
import { SystemClock, type Clock, type GuildId, type IsoDate, type RegistrationId, type TicketId } from '../../../shared/types.js';
import type { LtAdjustment, LtCandidate, LtContext, LtDraft, LtProposal, LtProposalRef, LtResult, LtStore } from '../../../core/ops/domain/lt-ticket.js';
import type { PublicLtRegistration } from '../../../core/ops/domain/types.js';
import type { OpsRepository } from '../../../core/ops/ports/ops-repository.js';

type Db = Database.Database;
const invalid = { ok: false, error: 'invalid_state' } as const;
const failed = { ok: false, error: 'db_error' } as const;
const done = { ok: true, value: undefined } as const;
function changed(count: number): void {
  if (count !== 1) throw new Error('Expected one LT write');
}

function availability(db: Db, guild: GuildId, date: IsoDate, slot: number, except?: RegistrationId): LtResult<void> {
  if (db.prepare('SELECT 1 FROM meetup_occurrences WHERE event_date=? AND is_skipped=1').get(date))
    return { ok: false, error: 'invalid_proposal' };
  if (db.prepare(`SELECT 1 FROM lt_registrations WHERE guild_id=? AND event_date=?
    AND slot_index=? AND status='confirmed' AND registration_id IS NOT ?`).get(guild, date, slot, except ?? null))
    return { ok: false, error: 'slot_conflict' };
  return done;
}

// Only expose this adapter to trusted services. Authorization is not a SQL input field.
export class SqliteOpsRepository implements LtStore, Pick<OpsRepository, 'listConfirmedRegistrationsByDate'> {
  constructor(private readonly client: SqliteClient, private readonly clock: Clock = SystemClock) {}

  // No network effects inside retryable work. After any mutation, failures MUST throw.
  private write<T>(work: (db: Db, now: string) => LtResult<T>): LtResult<T> {
    const result = this.client.runImmediateTransaction(db => work(db, this.clock.now().toISOString()));
    return result.ok ? result.value : failed;
  }

  lookup(ctx: LtContext, operator: boolean): LtResult<{ticketId: TicketId}> {
    try {
      const row = this.client.prepare(`SELECT ticket_id AS ticketId FROM lt_tickets
        WHERE guild_id=? AND ticket_channel_id=? AND (?=1 OR applicant_user_id=?)`)
        .get(ctx.guildId, ctx.channelId, Number(operator), ctx.userId) as {ticketId: TicketId} | undefined;
      return row ? { ok: true, value: row } : invalid;
    } catch { return failed; }
  }

  open(ctx: LtContext, draft: LtDraft): LtResult<{ ticketId: TicketId }> {
    return this.write<{ ticketId: TicketId }>((db, now) => {
      const ticketId = randomUUID() as TicketId;
      const result = db.prepare(`INSERT INTO lt_tickets
        (ticket_id,guild_id,ticket_channel_id,applicant_user_id,status,private_notes,
         draft_title,draft_speaker_name,draft_summary,created_at,updated_at)
        VALUES (?,?,?,?,'open',?,?,?,?,?,?) ON CONFLICT(ticket_channel_id) DO NOTHING`)
        .run(ticketId, ctx.guildId, ctx.channelId, ctx.userId, draft.privateNotes ?? '',
          draft.draftTitle ?? '', draft.draftSpeakerName ?? '', draft.draftSummary ?? '', now, now);
      return result.changes === 1 ? { ok: true, value: { ticketId } } : { ok: false, error: 'channel_already_exists' };
    });
  }

  propose(ctx: LtContext, p: LtCandidate): LtResult<LtProposal> {
    return this.write<LtProposal>((db, now) => {
      const free = availability(db, ctx.guildId, p.eventDate, p.slotIndex);
      if (!free.ok) return free;
      const ticket = db.prepare(`UPDATE lt_tickets SET status='proposed', proposed_event_date=?,
        proposed_slot_index=?, updated_at=? WHERE ticket_id=? AND guild_id=?
        AND ticket_channel_id=? AND status IN ('open','proposed')`)
        .run(p.eventDate, p.slotIndex, now, p.ticketId, ctx.guildId, ctx.channelId);
      if (!ticket.changes) return invalid;
      const row = db.prepare(`INSERT INTO lt_proposals
        (ticket_id,version,event_date,slot_index,public_title,public_speaker_name,public_summary,operator_user_id,proposed_at)
        VALUES (?,1,?,?,?,?,?,?,?) ON CONFLICT(ticket_id) DO UPDATE SET
        version=version+1,event_date=excluded.event_date,slot_index=excluded.slot_index,
        public_title=excluded.public_title,public_speaker_name=excluded.public_speaker_name,
        public_summary=excluded.public_summary,operator_user_id=excluded.operator_user_id,proposed_at=excluded.proposed_at
        RETURNING ticket_id AS ticketId,version,event_date AS eventDate,slot_index AS slotIndex,
        public_title AS publicTitle,public_speaker_name AS publicSpeakerName,public_summary AS publicSummary`)
        .get(p.ticketId, p.eventDate, p.slotIndex, p.publicTitle, p.publicSpeakerName, p.publicSummary,
          ctx.userId, now) as LtProposal | undefined;
      if (!row) throw new Error('Missing proposal');
      return { ok: true, value: row };
    });
  }

  confirm(ctx: LtContext, ref: LtProposalRef): LtResult<{ registrationId: RegistrationId }> {
    return this.write<{ registrationId: RegistrationId }>((db, now) => {
      const key = [ref.ticketId, ctx.guildId, ctx.channelId, ctx.userId];
      const row = db.prepare(`SELECT t.status FROM lt_tickets t JOIN lt_proposals p USING(ticket_id)
        WHERE t.ticket_id=? AND t.guild_id=? AND t.ticket_channel_id=? AND t.applicant_user_id=?
        AND p.version=? AND p.event_date=? AND p.slot_index=?
        AND t.proposed_event_date=p.event_date AND t.proposed_slot_index=p.slot_index`)
        .get(...key, ref.version, ref.eventDate, ref.slotIndex) as { status: string } | undefined;
      if (row?.status === 'confirmed') return { ok: false, error: 'ticket_already_confirmed' };
      if (row?.status !== 'proposed') return invalid;
      const free = availability(db, ctx.guildId, ref.eventDate, ref.slotIndex);
      if (!free.ok) return free;
      const registrationId = randomUUID() as RegistrationId;
      changed(db.prepare(`INSERT INTO lt_registrations
        (registration_id,ticket_id,guild_id,event_date,slot_index,public_speaker_name,
         public_title,public_summary,status,confirmed_by_user_id,confirmed_at,updated_at)
        SELECT ?,ticket_id,?,event_date,slot_index,public_speaker_name,public_title,public_summary,
          'confirmed',?,?,? FROM lt_proposals WHERE ticket_id=? AND version=?`)
        .run(registrationId, ctx.guildId, ctx.userId, now, now, ref.ticketId, ref.version).changes);
      changed(db.prepare(`UPDATE lt_tickets SET status='confirmed', updated_at=?
        WHERE ticket_id=? AND guild_id=? AND ticket_channel_id=? AND applicant_user_id=?
        AND status='proposed' AND proposed_event_date=? AND proposed_slot_index=?
        AND EXISTS (SELECT 1 FROM lt_proposals p WHERE p.ticket_id=lt_tickets.ticket_id AND p.version=?)`)
        .run(now, ...key, ref.eventDate, ref.slotIndex, ref.version).changes);
      return { ok: true, value: { registrationId } };
    });
  }

  private owns(db: Db, ctx: LtContext, id: RegistrationId): boolean {
    return !!db.prepare(`SELECT 1 FROM lt_registrations r JOIN lt_tickets t USING(ticket_id)
      WHERE r.registration_id=? AND r.status='confirmed' AND r.guild_id=t.guild_id
      AND t.guild_id=? AND t.ticket_channel_id=?`).get(id, ctx.guildId, ctx.channelId);
  }

  adjust(ctx: LtContext, p: LtAdjustment): LtResult<void> {
    return this.write<void>((db, now) => {
      if (!this.owns(db, ctx, p.registrationId)) return invalid;
      const free = availability(db, ctx.guildId, p.eventDate, p.slotIndex, p.registrationId);
      if (!free.ok) return free;
      changed(db.prepare(`UPDATE lt_registrations SET event_date=?,slot_index=?,public_speaker_name=?,
        public_title=?,public_summary=?,updated_at=? WHERE registration_id=? AND status='confirmed'`)
        .run(p.eventDate, p.slotIndex, p.publicSpeakerName, p.publicTitle, p.publicSummary, now, p.registrationId).changes);
      return done;
    });
  }

  cancel(ctx: LtContext, id: RegistrationId, reason: string): LtResult<void> {
    return this.write<void>((db, now) => {
      if (!this.owns(db, ctx, id)) return invalid;
      changed(db.prepare(`UPDATE lt_registrations SET status='cancelled',cancelled_at=?,cancel_reason=?,updated_at=?
        WHERE registration_id=? AND status='confirmed'`).run(now, reason, now, id).changes);
      db.prepare(`UPDATE lt_tickets SET status='closed',closed_at=?,updated_at=?
        WHERE guild_id=? AND ticket_channel_id=? AND status='confirmed'`).run(now, now, ctx.guildId, ctx.channelId);
      return done;
    });
  }

  finish(ctx: LtContext, id: TicketId, target: 'closed' | 'archived'): LtResult<void> {
    return this.write<void>((db, now) => {
      if (target === 'archived' && db.prepare(
        "SELECT 1 FROM lt_tickets WHERE ticket_id=? AND guild_id=? AND ticket_channel_id=? AND status='archived'"
      ).get(id, ctx.guildId, ctx.channelId)) return done;
      const update = target === 'closed'
        ? "status='closed',closed_at=? WHERE status IN ('open','proposed','confirmed')"
        : "status='archived',archived_at=? WHERE status='closed'";
      const result = db.prepare('UPDATE lt_tickets SET updated_at=?,' + update +
        ' AND ticket_id=? AND guild_id=? AND ticket_channel_id=?').run(now, now, id, ctx.guildId, ctx.channelId);
      return result.changes === 1 ? done : invalid;
    });
  }

  async listConfirmedRegistrationsByDate(guild: GuildId, date: IsoDate):
    ReturnType<OpsRepository['listConfirmedRegistrationsByDate']> {
    try {
      const rows = this.client.prepare(`SELECT registration_id AS registrationId,ticket_id AS ticketId,
        guild_id AS guildId,event_date AS eventDate,slot_index AS slotIndex,
        public_speaker_name AS publicSpeakerName, public_title AS publicTitle, public_summary AS publicSummary,
        status,confirmed_by_user_id AS confirmedByUserId,confirmed_at AS confirmedAt,updated_at AS updatedAt
        FROM lt_registrations WHERE guild_id=? AND event_date=? AND status='confirmed' ORDER BY slot_index`)
        .all(guild, date) as PublicLtRegistration[];
      return { ok: true, value: rows };
    } catch { return failed; }
  }
}
