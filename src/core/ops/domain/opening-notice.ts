import type { OpsScheduleConfig, PublicMeetupExportEntry, DiscordEmbedPayload } from './types.js';

export function openingNotice(entry: PublicMeetupExportEntry, config: OpsScheduleConfig,
    extraNote: string): DiscordEmbedPayload {
  const title = ('開場しました｜' + entry.title).replaceAll('@','＠');
  const talks = entry.ltSlots.filter(s => s.status === 'confirmed')
    .map(s => s.slotIndex + '. ' + s.title + '（' + s.speakerName + '）');
  const description = [
    entry.eventDate + ' ' + config.eventTime + ' JST',
    'グループインスタンスに参加：' + config.vrcGroupUrl,
    entry.note, extraNote, ...talks
  ].filter(Boolean).join('\n').replaceAll('@','＠');
  if (title.length > 256 || description.length > 4096) throw new Error('embed_too_long');
  return { title, description, color: 3447003 };
}
