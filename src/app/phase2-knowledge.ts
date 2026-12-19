import { findExcerpt, termPattern, type KnowledgeConditions } from './knowledge-excerpt.js';
import { createHash } from 'node:crypto';
import type { SqliteClient } from '../platform/storage/sqlite-client.js';

export type KnowledgeVerdict = 'allow' | 'deny' | 'unknown';
export type KnowledgePage =
  | { kind: 'body'; body: string; title: string; fetchedAt: string }
  | { kind: 'snippet'; text: string }
  | { kind: 'redirect'; next: string }
  | { kind: 'failed' };

// Trusted production adapter REQUIRED. No ambient fetch fallback. Enforce origin policy
// and public DNS at each stage. Bind the approved peer to the actual socket per request,
// revalidate at dial time, enforce timeout/stream byte limits, no automatic redirects,
// credentials, private network access or forwarded cookies. Return verified text only.
export interface KnowledgeTransport {
  inspect(url: string, stage: 'target' | 'connect'): Promise<KnowledgeVerdict>;
  fetch(url: string): Promise<KnowledgePage>;
}

export type KnowledgeScope = 'public' | 'limited' | 'unknown';

interface Context {
  guildId: string;
  channelId: string;
  userId: string;
}

export interface KnowledgeSave extends Context {
  text: string;
  scope: KnowledgeScope;
}
export type KnowledgeSaveInput = KnowledgeSave;

export interface KnowledgeRecall extends Context, KnowledgeConditions {
  includeDocument?: (title: string) => boolean;
  query: string;
  mode: 'chat' | 'named' | 'research';
  destination: 'public' | 'limited';
  allowedChannels: string[];
  limit: number;
}
export type KnowledgeRecallInput = KnowledgeRecall;

interface SourceRow {
  id: number;
  body_sha256: string;
  source_url: string;
  title: string;
  body: string;
  scope: string;
  fetched_at: string;
}

export interface KnowledgeRecallResult {
  total: number;
  sources: string[];
  reply: string;
  externalEvidence: Array<{ sourceUrl: string; text: string; title?: string; fetchedAt?: string; isCurrent?: (now: number, maxAge: number) => boolean }>;
}

export interface KnowledgeService {
  read(input: KnowledgeRecall): KnowledgeRecallResult;
  save(input: KnowledgeSave): Promise<{ status: 'saved' | 'not_saved' }>;
  recall(input: KnowledgeRecall): Promise<KnowledgeRecallResult>;
}

function empty(): KnowledgeRecallResult {
  return { total: 0, sources: [], reply: '', externalEvidence: [] };
}

function validContext(input: Context): boolean {
  return [input.guildId, input.channelId, input.userId].every(
    (id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !/\s/.test(id),
  );
}

function cleanUrl(raw: string, from?: string): string {
  const url = new URL(raw, from);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048) {
    throw new Error('Unsupported source');
  }
  url.hash = '';
  return url.href;
}

async function retrieve(input: string, adapter: KnowledgeTransport) {
  if (input.length > 8192) return;
  const urls = input.match(/https:\/\/[^\s<>"「」『』。、！？]+/giu);
  if (!urls || urls.length !== 1 || !urls[0]) return;
  const prose = input.replace(urls[0], '');
  if (
    !/(?:覚えて|保存して|記録して|登録して|覚えといて)/u.test(prose) ||
    /(?:しない|しなく|しなくて|しちゃだめ|しちゃダメ|しないで|不要|やめて|しないこと)/u.test(prose)
  ) {
    return;
  }
  let url = cleanUrl(urls[0]);
  const seen = new Set<string>();
  for (let hop = 0; hop <= 4; hop++) {
    if (seen.has(url)) return;
    seen.add(url);
    if ((await adapter.inspect(url, 'target')) !== 'allow') return;
    if ((await adapter.inspect(url, 'connect')) !== 'allow') return;
    const page = await adapter.fetch(url);
    if (page.kind === 'redirect') {
      url = cleanUrl(page.next, url);
      continue;
    }
    if (
      page.kind !== 'body' ||
      !page.body.trim() ||
      Buffer.byteLength(page.body) > 524288 ||
      !page.title.trim() ||
      page.title.length > 512 ||
      !Number.isFinite(Date.parse(page.fetchedAt))
    ) {
      return;
    }
    return { url, page };
  }
  return;
}

// FTS matches each term literally. Operators and quotes supplied by a caller are never syntax.
function matchingWords(q: string) {
  const words = [...new Set(q.split(/\s+/u))];
  const indexed = words.filter(word => Array.from(word).length >= 3);
  const short = words.filter(word => Array.from(word).length < 3);
  const clauses: string[] = [];
  const params: string[] = [];
  if (indexed.length) {
    clauses.push('knowledge_fts MATCH ?');
    params.push(indexed.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
  }
  for (const word of short) {
    clauses.push('(instr(lower(d.title),lower(?)) > 0 OR instr(lower(d.body),lower(?)) > 0)');
    params.push(word, word);
  }
  const join = indexed.length ? ' JOIN knowledge_fts ON knowledge_fts.rowid=d.id ' : ' ';
  return { join, match: clauses.join(' AND '), params, patterns: words.map(termPattern) };
}

// The caller supplies trusted, freshly resolved guild, visibility and permission context,
// never fields copied from a user's message. 'limited' represents one channel only.
// An unknown document may be retained but never retrieved. No LT table joins.
export function createKnowledge(client: SqliteClient, transport: KnowledgeTransport): KnowledgeService {
  const db = client.getDatabase();

  async function save(x: KnowledgeSave): Promise<{ status: 'saved' | 'not_saved' }> {
    try {
      if (!validContext(x) || !['public', 'limited', 'unknown'].includes(x.scope)) {
        return { status: 'not_saved' };
      }
      const verified = await retrieve(x.text, transport);
      if (!verified) return { status: 'not_saved' };
      const { url, page } = verified;
      const digest = createHash('sha256').update(page.body, 'utf8').digest('hex');
      // Single statement in an IMMEDIATE transaction includes every FTS trigger, all or nothing.
      const tx = client.runImmediateTransaction((txDb) =>
        txDb
          .prepare(
            'INSERT INTO knowledge_documents(guild_id,channel_id,submitted_by,scope,source_url,title,body,body_sha256,fetched_at) ' +
              'VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,channel_id,scope,source_url) DO UPDATE SET ' +
              'submitted_by=excluded.submitted_by,title=excluded.title,body=excluded.body,' +
              'body_sha256=excluded.body_sha256,fetched_at=excluded.fetched_at',
          )
          .run(x.guildId, x.channelId, x.userId, x.scope, url, page.title, page.body, digest, page.fetchedAt),
      );
      return { status: tx.ok && tx.value.changes === 1 ? 'saved' : 'not_saved' };
    } catch {
      return { status: 'not_saved' };
    }
  }

  function read(x: KnowledgeRecall): KnowledgeRecallResult {
    const q = x.query.trim();
    if (
      !validContext(x) ||
      !q ||
      q.length > 256 ||
      q.includes('\0') ||
      !Number.isSafeInteger(x.limit) ||
      x.limit < 1 ||
      !['chat', 'named', 'research'].includes(x.mode) ||
      !['public', 'limited'].includes(x.destination)
    ) {
      return empty();
    }
    const local =
      x.destination === 'limited' &&
      Array.isArray(x.allowedChannels) &&
      x.allowedChannels.includes(x.channelId);
    // Apply visibility in SQL, then exact term, platform and age constraints before counting or limiting.
    const { join, match, params, patterns } = matchingWords(q);
    const rows = db
      .prepare(
        'SELECT d.id,d.body_sha256,d.source_url,d.title,d.body,d.scope,d.fetched_at FROM knowledge_documents d' +
          join +
          "WHERE d.guild_id=? AND (d.scope='public' OR (d.scope='limited' AND ?=1 AND d.channel_id=?)) AND " +
          match +
          ' ORDER BY d.fetched_at DESC,d.id DESC',
      )
      .iterate(x.guildId, local ? 1 : 0, x.channelId, ...params) as Iterable<SourceRow>;
    const result = empty();
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const key = row.scope + ':' + row.source_url;
      if (seen.has(key)) continue;
      seen.add(key);
      if (x.includeDocument && !x.includeDocument(row.title)) continue;
      const text = findExcerpt(row.title, row.body, patterns, x, row.fetched_at);
      if (text === undefined) continue;
      result.total++;
      if (result.sources.length >= Math.min(20, x.limit)) continue;
      result.sources.push(row.source_url);
      lines.push(row.title + '：' + text + '\n' + row.source_url);
      if (row.scope === 'public' && x.mode === 'research') {
        result.externalEvidence.push({
          sourceUrl: row.source_url,
          text,
          title: row.title,
          fetchedAt: row.fetched_at,
          isCurrent(now, maxAge) {
            try {
              const latest = db.prepare(`SELECT title,body_sha256,fetched_at FROM knowledge_documents
                WHERE guild_id=? AND scope='public' AND source_url=? ORDER BY fetched_at DESC,id DESC LIMIT 1`)
                .get(x.guildId, row.source_url) as SourceRow | undefined;
              if (!latest || latest.title !== row.title || latest.body_sha256 !== row.body_sha256) return false;
              const age = now - Date.parse(latest.fetched_at);
              return age >= 0 && age <= maxAge;
            } catch {
              console.warn('[知見] 保存済み資料の公開状態を確認できなかったため使用を中止しました。');
              return false;
            }
          },
        });
      }
    }
    result.reply = lines.join('\n\n');
    return result;
  }

  return { save, read, recall: async x => read(x) };
}
