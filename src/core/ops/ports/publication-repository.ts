import type { ChannelId, GuildId, IsoDate, IsoDateTime, UserId } from '../../../shared/types.js';
import type { ScheduledDeliveryEventKey, PublicLtSlotExport } from '../domain/types.js';

export interface Attempt {
  key: ScheduledDeliveryEventKey;
  date: IsoDate;
  channel: ChannelId;
  hash: string;
  at: IsoDateTime;
}

export interface PublicationRepository {
  // Synchronous IMMEDIATE transaction. Never pass an async callback or dispatch inside.
  atomic<T>(work: () => T): T;
  digest(text: string): string;
  slots(guild: GuildId, date: IsoDate): PublicLtSlotExport[];
  override(date: IsoDate): { title: string | null; note: string | null } | undefined;
  skipped(): IsoDate[];
  adjust(date: IsoDate, count: number, title: string, note: string, skip: boolean, at: IsoDateTime): void;
  calendar(date: IsoDate): { status: string; hash: string } | undefined;
  recordCalendar(date: IsoDate, hash: string, submittedBy: UserId | null, at: IsoDateTime): void;
  delivery(key: ScheduledDeliveryEventKey, date: IsoDate): { status: 'sent' | 'unknown'; hash: string } | undefined;
  reserve(attempt: Attempt): void;
  unknown(attempt: Attempt): void;
  finish(attempt: Attempt, id: string, at: IsoDateTime, actor: UserId | null, note: string): void;
}
