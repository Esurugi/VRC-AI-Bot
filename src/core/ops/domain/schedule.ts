import type { IsoDate } from '../../../shared/types.js';
import type { OpsScheduleConfig } from './types.js';

// The storage layer also checks mutable occurrence overrides under the writer lock.
export function validLtSlot(config: OpsScheduleConfig, date: IsoDate, slot: number, now: Date): boolean {
  if (config.timezone !== 'Asia/Tokyo' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(config.eventTime)
    || !Number.isSafeInteger(config.maxSlotsPerMeetup) || !Number.isSafeInteger(slot)
    || slot < 1 || slot > config.maxSlotsPerMeetup
    || date < config.firstEventDate || config.skipDates.includes(date)) return false;
  const day = new Date(date + 'T00:00:00Z');
  return day.getUTCDay() === 1 && day.toISOString().slice(0, 10) === date
    && Date.parse(date + 'T' + config.eventTime + ':00+09:00') > now.getTime();
}
