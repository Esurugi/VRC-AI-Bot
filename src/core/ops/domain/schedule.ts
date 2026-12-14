import type { IsoDate } from '../../../shared/types.js';
import type { OpsScheduleConfig } from './types.js';

export type LtSlotError =
  | 'invalid_date_format'
  | 'not_monday'
  | 'before_first_event'
  | 'date_skipped'
  | 'past_event'
  | 'slot_out_of_range';

// The storage layer also checks mutable occurrence overrides under the writer lock.
export function diagnoseLtSlot(config: OpsScheduleConfig, date: IsoDate, slot: number, now: Date): LtSlotError | null {
  if (config.timezone !== 'Asia/Tokyo' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(config.eventTime)) return 'invalid_date_format';
  const day = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return 'invalid_date_format';
  if (day.getUTCDay() !== 1) return 'not_monday';
  if (date < config.firstEventDate) return 'before_first_event';
  if (config.skipDates.includes(date)) return 'date_skipped';
  if (!Number.isSafeInteger(config.maxSlotsPerMeetup) || !Number.isSafeInteger(slot)
    || slot < 1 || slot > config.maxSlotsPerMeetup) return 'slot_out_of_range';
  if (Date.parse(date + 'T' + config.eventTime + ':00+09:00') <= now.getTime()) return 'past_event';
  return null;
}

export function validLtSlot(config: OpsScheduleConfig, date: IsoDate, slot: number, now: Date): boolean {
  return diagnoseLtSlot(config, date, slot, now) === null;
}
