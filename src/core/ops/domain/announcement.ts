import type { OpsScheduleConfig, PublicMeetupExportEntry, DiscordEmbedPayload } from './types.js';

export type WeeklyTemplate = { title: string; description: string; color: number };
export function readPublicationTemplate(raw: unknown): WeeklyTemplate {
  if (!raw || typeof raw !== 'object') throw new Error('invalid_template');
  const { title, description, color } = raw as Partial<WeeklyTemplate>;
  if (typeof title !== 'string' || typeof description !== 'string' ||
      typeof color !== 'number' || !Number.isInteger(color) || color < 0 || color > 0xffffff ||
      !['title','event_date','event_time'].every(k => title.includes('{{' + k + '}}')) ||
      !['talks','note','group','panel'].every(k => description.includes('{{' + k + '}}')) ||
      /[{}]|@everyone|@here/i.test((title + description).replace(/{{(?:title|event_date|event_time|talks|note|group|panel)}}/g, ''))) {
    throw new Error('invalid_template');
  }
  return { title, description, color };
}

function quiet(s: string): string {
  return s.replaceAll('@', '＠');
}

export function announcement(entry: PublicMeetupExportEntry, config: OpsScheduleConfig,
    template: WeeklyTemplate): DiscordEmbedPayload {
  const talks = entry.ltSlots.filter(s => s.status === 'confirmed').map(s =>
    s.slotIndex + '. ' + s.title + '（' + s.speakerName + '）' + (s.summary ? '\n' + s.summary : ''));
  const fields: Record<string, string> = {
    title: entry.title, event_date: entry.eventDate, event_time: config.eventTime,
    group: config.vrcGroupUrl, panel: config.ltPanelChannelId,
    talks: talks.join('\n') || '今週はなし', note: entry.note ?? ''
  };
  const render = (s: string) => quiet(s.replace(/{{(\w+)}}/g, (_, k: string) => fields[k] ?? '').trim());
  const title = render(template.title);
  const description = render(template.description);
  if (title.length > 256 || description.length > 4096) throw new Error('embed_too_long');
  return { title, description, color: template.color };
}
