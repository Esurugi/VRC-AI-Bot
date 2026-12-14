import type { IsoDate } from '../../../shared/types.js';
import { formatIsoDateJst, getJstDateParts, parseIsoDateJst, resolveMeetupCount } from '../../../shared/time-jst.js';
import type { OpsScheduleConfig, PublicLtSlotExport, PublicMeetupExportEntry } from './types.js';

export function validMonday(date: IsoDate, config: OpsScheduleConfig): boolean {
  const day = parseIsoDateJst(date);
  return date >= config.firstEventDate && getJstDateParts(day).dayOfWeek === 1 && formatIsoDateJst(day) === date;
}

export function publicEntry(config: OpsScheduleConfig, date: IsoDate, skipped: readonly IsoDate[],
    override: { title: string | null; note: string | null } | undefined,
    rows: readonly PublicLtSlotExport[]): PublicMeetupExportEntry {
  const meetupNumber = resolveMeetupCount(config.firstEventDate, skipped, date);
  const isSkipped = skipped.includes(date);
  const ltSlots: PublicLtSlotExport[] = [];
  if (!isSkipped) {
    for (let index = 1; index <= config.maxSlotsPerMeetup; index++) {
      const row = rows.find(r => r.status === 'confirmed' && r.slotIndex === index);
      ltSlots.push(row
        ? { slotIndex: index, status: 'confirmed', speakerName: row.speakerName, title: row.title, summary: row.summary }
        : { slotIndex: index, status: 'empty', speakerName: '', title: '', summary: '' });
    }
    if (ltSlots.filter(r => r.status === 'confirmed').length !== rows.filter(r => r.status === 'confirmed').length)
      throw new Error('invalid_slots');
  }
  return { eventDate: date, meetupNumber, isSkipped, ltSlots,
    title: override?.title || (isSkipped ? '休会' : '【第' + meetupNumber + '回】' + config.meetupTitlePrefix),
    ...(override?.note ? { note: override.note } : {}) };
}
