import type { OpsScheduleConfig, PublicMeetupExportEntry } from './types.js';

export function calendarJson(entry: PublicMeetupExportEntry, config: OpsScheduleConfig): string {
  return JSON.stringify({ title: entry.title, date: entry.eventDate, time: config.eventTime,
    timezone: 'Asia/Tokyo', group: config.vrcGroupUrl, note: entry.note ?? '',
    talks: entry.ltSlots.filter(s => s.status === 'confirmed').map(s => ({
      slot: s.slotIndex, title: s.title, speaker: s.speakerName, summary: s.summary
    })) }, null, 2);
}
