import { createHash } from 'node:crypto';
import type { GuildId, IsoDate, IsoDateTime, UserId } from '../../shared/types.js';
import type { PublicLtSlotExport, ScheduledDeliveryEventKey } from '../../core/ops/domain/types.js';
import type { Attempt, PublicationRepository } from '../../core/ops/ports/publication-repository.js';
import type { SqliteClient } from './sqlite-client.js';

export class SqlitePublicationRepository implements PublicationRepository {
  constructor(private readonly client: SqliteClient) {}

  atomic<T>(work: () => T): T {
    return this.client.getDatabase().transaction(work).immediate();
  }

  digest(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  slots(guild: GuildId, date: IsoDate): PublicLtSlotExport[] {
    return this.client.prepare(`SELECT slot_index AS slotIndex, public_speaker_name AS speakerName,
      public_title AS title, public_summary AS summary, status FROM lt_registrations
      WHERE guild_id=? AND event_date=? AND status='confirmed' AND cancelled_at IS NULL
      ORDER BY slot_index`).all(guild, date) as PublicLtSlotExport[];
  }

  override(date: IsoDate) {
    return this.client.prepare(`SELECT title_override AS title, note_override AS note FROM meetup_occurrences
      WHERE event_date=?`).get(date) as { title: string | null; note: string | null } | undefined;
  }

  skipped() {
    return this.client.prepare('SELECT event_date FROM meetup_occurrences WHERE is_skipped=1').pluck().all() as IsoDate[];
  }

  adjust(date: IsoDate, count: number, title: string, note: string, skip: boolean, at: IsoDateTime) {
    this.client.prepare(`INSERT INTO meetup_occurrences
      (event_date,meetup_number,title_override,note_override,is_skipped,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(event_date) DO UPDATE SET meetup_number=excluded.meetup_number,
      title_override=excluded.title_override,note_override=excluded.note_override,
      is_skipped=excluded.is_skipped,updated_at=excluded.updated_at`)
      .run(date, count, title || null, note || null, Number(skip), at);
  }

  calendar(date: IsoDate) {
    return this.client.prepare('SELECT status, content_hash AS hash FROM vrc_calendar_submissions WHERE event_date=?')
      .get(date) as { status: string; hash: string } | undefined;
  }

  recordCalendar(date: IsoDate, hash: string, submittedBy: UserId | null, at: IsoDateTime) {
    this.client.prepare(`INSERT INTO vrc_calendar_submissions
      (event_date,status,content_hash,submitted_by_user_id,submitted_at,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(event_date) DO UPDATE SET status=excluded.status,content_hash=excluded.content_hash,
      submitted_by_user_id=excluded.submitted_by_user_id,submitted_at=excluded.submitted_at,updated_at=excluded.updated_at`)
      .run(date, submittedBy ? 'submitted' : 'unsubmitted', hash, submittedBy, submittedBy ? at : null, at);
  }

  delivery(key: ScheduledDeliveryEventKey, date: IsoDate) {
    const sent = this.client.prepare(`SELECT message_id AS id, payload_hash AS hash FROM scheduled_deliveries
      WHERE event_key=? AND occurrence_date=?`).get(key, date) as {id: string | null; hash: string} | undefined;
    if (sent?.id?.trim()) return { status: 'sent' as const, hash: sent.hash };
    if (sent || this.client.prepare('SELECT 1 FROM delivery_attempts WHERE event_key=? AND occurrence_date=?').get(key,date)
      || (key === 'opening_notice' && this.client.prepare('SELECT 1 FROM opening_notices WHERE event_date=?').get(date)))
      return { status: 'unknown' as const, hash: '' };
    return undefined;
  }

  reserve(a: Attempt) {
    this.client.prepare(`INSERT INTO delivery_attempts
      (event_key,occurrence_date,channel_id,payload_hash,state,attempted_at) VALUES (?,?,?,?,'pending',?)`)
      .run(a.key,a.date,a.channel,a.hash,a.at);
  }

  unknown(a: Attempt) {
    this.client.prepare(`UPDATE delivery_attempts SET state='unknown'
      WHERE event_key=? AND occurrence_date=? AND state='pending' AND payload_hash=?`).run(a.key,a.date,a.hash);
  }

  finish(a: Attempt, id: string, at: IsoDateTime, actor: UserId | null, note: string) {
    this.atomic(() => {
      const updated = this.client.prepare(`UPDATE delivery_attempts SET state='sent'
        WHERE event_key=? AND occurrence_date=? AND state='pending' AND payload_hash=?`).run(a.key,a.date,a.hash);
      if (updated.changes !== 1) throw new Error('claim_lost');
      this.client.prepare(`INSERT INTO scheduled_deliveries
        (event_key,occurrence_date,channel_id,message_id,payload_hash,delivered_at) VALUES (?,?,?,?,?,?)`)
        .run(a.key,a.date,a.channel,id,a.hash,at);
      if (a.key === 'opening_notice')
        this.client.prepare(`INSERT INTO opening_notices
          (event_date,channel_id,message_id,announced_by_user_id,announced_at,extra_note) VALUES (?,?,?,?,?,?)`)
          .run(a.date,a.channel,id,actor,at,note);
    });
  }
}
