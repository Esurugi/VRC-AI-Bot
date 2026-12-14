import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { OpsScheduleConfig } from '../core/ops/domain/types.js';
import type { GuildId, RoleId, ChannelId, IsoDate } from '../shared/types.js';

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);
const monday = z.string().date().refine(d => new Date(d + 'T00:00Z').getUTCDay() === 1)
  .transform(d => d as IsoDate);
const channel = snowflake.transform(s => s as ChannelId);
const https = z.string().url().startsWith('https://');
const schema = z.object({
  guildId: snowflake.transform(s => s as GuildId),
  announceChannelId: channel, ltPanelChannelId: channel, ticketCategoryId: channel.optional(),
  operatorRoleIds: z.array(snowflake.transform(s => s as RoleId)).min(1),
  timezone: z.literal('Asia/Tokyo'), announceWeekday: z.literal(1),
  announceTime: z.literal('18:00'), eventTime: z.literal('21:00'),
  firstEventDate: monday, skipDates: z.array(monday),
  maxSlotsPerMeetup: z.number().int().min(1).max(25),
  embedTemplatePath: z.string().trim().min(1),
  vrcGroupUrl: https, vrcCalendarFormUrl: https, meetupTitlePrefix: z.string().trim().min(1),
}).strict();

export interface AppConfig {
  token: string;
  applicationId: string;
  dbPath: string;
  schedule: OpsScheduleConfig;
  template: unknown;
  testChannelId?: ChannelId;
}

export function loadConfig(env = process.env,
  read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))): AppConfig {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error('Missing ' + key);
    return value;
  };
  const { ticketCategoryId, ...ops } = schema.parse(read(required('BOT_OPS_CONFIG_PATH')));
  const testChannelId = channel.optional().parse(env.BOT_TEST_CHANNEL_ID?.trim() || undefined);
  if (ops.announceChannelId === ops.ltPanelChannelId || ops.guildId !== required('DISCORD_GUILD_ID') ||
      ops.operatorRoleIds.some(id => String(id) === ops.guildId) ||
      (testChannelId && [ops.announceChannelId, ops.ltPanelChannelId, ticketCategoryId].includes(testChannelId))) {
    throw new Error('Unsafe guild, role or test destination');
  }
  return {
    token: required('DISCORD_BOT_TOKEN'), applicationId: snowflake.parse(required('DISCORD_APPLICATION_ID')),
    dbPath: required('BOT_DB_PATH'),
    schedule: { ...ops, ...(ticketCategoryId ? { ticketCategoryId } : {}) },
    template: z.record(z.unknown()).parse(read(ops.embedTemplatePath)),
    ...(testChannelId ? { testChannelId } : {}),
  };
}
