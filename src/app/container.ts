import { SqliteClient } from '../platform/storage/sqlite-client.js';
import { SqliteOpsRepository } from '../platform/storage/repositories/sqlite-ops-repository.js';
import { SqlitePublicationRepository } from '../platform/storage/sqlite-publication-repository.js';
import { PublicationService } from '../core/ops/services/publication-service.js';
import { LtTicketService } from '../core/ops/services/lt-ticket-service.js';
import type { DiscordOpsPort } from '../core/ops/ports/discord-ops-port.js';
import { SystemClock, type ChannelId, type Clock } from '../shared/types.js';
import type { AppConfig } from './config.js';

export function createContainer(config: AppConfig,
  discord: Pick<DiscordOpsPort, 'postWeeklyAnnouncement' | 'postOpeningNotice'>,
  clock: Clock = SystemClock) {
  const db = new SqliteClient({ path: config.dbPath, clock });
  try {
    if (!db.applyMigrations().ok) throw new Error('Migration failed');
    const tickets = new LtTicketService(new SqliteOpsRepository(db, clock), config.schedule, clock);
    const publication = new PublicationService(config.schedule, config.template,
      new SqlitePublicationRepository(db), discord, clock);
    const matchesApplicant = (channel: ChannelId, user: string) =>
      !!db.prepare('SELECT 1 FROM lt_tickets WHERE guild_id=? AND ticket_channel_id=? AND applicant_user_id=?')
        .get(config.schedule.guildId, channel, user);
    return { db, tickets, publication, matchesApplicant, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
