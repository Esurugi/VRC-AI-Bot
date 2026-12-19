import { createHash } from 'node:crypto';
import type { ChatEvent } from '../../../ports/chat-search.js';
import type { PublicObservations } from '../../../ports/chat-history.js';
import type { SqliteClient } from '../sqlite-client.js';

function fingerprint(e: ChatEvent): string {
  return createHash('sha256').update(JSON.stringify([
    e.guildId, e.channelId, e.threadId, e.parentChannelId, e.authorId,
    e.authorClass, e.id, e.at, e.replyTo, e.text,
  ])).digest('hex');
}

export function publicObservations(client: SqliteClient, lifetimeMs: number): PublicObservations {
  const db = client.getDatabase();
  const prune = db.prepare('DELETE FROM chat_public_observations WHERE observed_at < ?');
  const insert = db.prepare(`INSERT OR IGNORE INTO chat_public_observations
    (guild_id,channel_id,parent_id,message_id,observed_at,fingerprint) VALUES (?,?,?,?,?,?)`);
  const recent = db.prepare(`SELECT 1 FROM chat_public_observations WHERE guild_id=? AND channel_id=?
    AND observed_at>=? AND observed_at<? LIMIT 1`);
  const known = db.prepare(`SELECT 1 FROM chat_public_observations WHERE guild_id=? AND channel_id=?
    AND message_id=? AND fingerprint=?`);
  const places = db.prepare(`SELECT DISTINCT channel_id FROM chat_public_observations
    WHERE guild_id=?`).pluck();
  const dropPlace = db.prepare('DELETE FROM chat_public_observations WHERE guild_id=? AND (channel_id=? OR parent_id=?)');
  const forget = db.prepare('DELETE FROM chat_public_observations WHERE guild_id=? AND message_id=?');
  return {
    remember(e) {
      if (e.visibility !== 'public' || e.deleted || e.isEdit || (e.authorClass !== 'human' && !e.self)) return;
      // Do not let optional chat writes inherit SQLite's multi-second busy wait.
      // This block is synchronous. Restore the operations connection before yielding.
      const wait = db.pragma('busy_timeout', { simple:true });
      try {
        db.pragma('busy_timeout = 0');
        prune.run(e.at - lifetimeMs);
        insert.run(e.guildId, e.channelId, e.parentChannelId ?? null, e.id, e.at, fingerprint(e));
        return true;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') {
          console.warn('[雑談] 履歴の保存が競合したため、この投稿を見送りました。');
          return false;
        }
        throw error;
      } finally {
        db.pragma('busy_timeout = ' + Number(wait));
      }
    },
    hasRecent: (guild, channel, since, before) => Boolean(recent.get(guild, channel, since, before)),
    matches: e => e.visibility === 'public' && Boolean(known.get(e.guildId, e.channelId, e.id, fingerprint(e))),
    recentChannels: guild => places.all(guild) as string[],
    invalidate: (guild, channel) => { dropPlace.run(guild, channel, channel); },
    forget: (guild, id) => { forget.run(guild, id); },
  };
}
