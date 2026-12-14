import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import type BetterSqlite3 from 'better-sqlite3';
import { Result, type IsoDate, type UserId, type ChannelId } from '../../src/shared/types.js';
import type { OpsScheduleConfig } from '../../src/core/ops/domain/types.js';
import type { DiscordOpsPort } from '../../src/core/ops/ports/discord-ops-port.js';
import { PublicationService } from '../../src/core/ops/services/publication-service.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { SqlitePublicationRepository } from '../../src/platform/storage/sqlite-publication-repository.js';

export const date = '2026-01-12' as IsoDate;
export const actor = '100000000000000007' as UserId;
export const testChannel = '100000000000000008' as ChannelId;

export interface PublicationFixture {
  service: PublicationService;
  sender: Pick<DiscordOpsPort, 'postWeeklyAnnouncement' | 'postOpeningNotice'>;
  calls: Parameters<DiscordOpsPort['postWeeklyAnnouncement']>[0][];
  db: BetterSqlite3.Database;
  restart: () => PublicationService;
  register: (title: string, status?: string, guild?: string) => BetterSqlite3.RunResult;
  at: (value: string) => void;
}

export function fixture(t: TestContext): PublicationFixture {
  const config = JSON.parse(readFileSync('config/ops-config.example.json','utf8')) as OpsScheduleConfig;
  const template: unknown = JSON.parse(readFileSync(config.embedTemplatePath,'utf8'));
  let time = '18:00:00';
  const clock = { now: () => new Date(date + 'T' + time + '+09:00') };
  const client = new SqliteClient({ path: ':memory:', clock });
  t.after(() => client.close());
  Result.unwrap(client.applyMigrations());
  const db = client.getDatabase();
  const calls: Parameters<DiscordOpsPort['postWeeklyAnnouncement']>[0][] = [];
  const sender: Pick<DiscordOpsPort,'postWeeklyAnnouncement' | 'postOpeningNotice'> = {
    async postWeeklyAnnouncement(p) { calls.push(p); return { ok: true, value: '123' }; },
    async postOpeningNotice(p) { calls.push(p); return { ok: true, value: '456' }; }
  };
  const restart = () => new PublicationService(config,template,new SqlitePublicationRepository(client),sender,clock);
  const register = (title: string, status = 'confirmed', guild: string = config.guildId) =>
    db.prepare(`INSERT INTO lt_registrations
      (registration_id,guild_id,event_date,slot_index,public_speaker_name,public_title,public_summary,
       status,confirmed_by_user_id,confirmed_at,updated_at,cancel_reason)
      VALUES (?,?,?,1,'登壇者',?,'公開概要',?,'SECRET_operator','2026-01-01','2026-01-01',?)`)
      .run('SECRET_' + title,guild,date,title,status,status === 'cancelled' ? 'SECRET_reason' : null);
  return { service: restart(), sender, calls, db, restart, register, at: (value: string) => { time = value; } };
}
