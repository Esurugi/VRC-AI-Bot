import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKnowledge } from '../../src/app/phase2-knowledge.js';
import { buildVisibleFtsPort } from '../../src/app/phase2-chat-ports.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { ChatSearchEngine, InMemoryPublishReservationStore } from '../../src/core/qa/chat-search-engine.js';
import { Result } from '../../src/shared/types.js';

const now = Date.parse('2026-12-14T10:00:00Z');
const viewer = { guildId: 'test', channelId: 'chat', userId: 'reader' };
const query = 'VRChat PhysBones Show Avatar';
const related = 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/';
const body = 'VRChat の Quest 単体には PhysBones の上限がある。Show Avatar でも上限は変わらない。';
const corrections = [
  { id: 'same', scope: 'public', body, guildId: 'test', title: 'Avatar limits', url: related },
  { id: 'limited', scope: 'limited', body: query + ' PRIVATE_CANARY 制限', guildId: 'test' },
  { id: 'unknown', scope: 'unknown', body: query + ' UNKNOWN_CANARY 制限', guildId: 'test' },
  { id: 'other', scope: 'public', body: query + ' OTHER_CANARY 制限', guildId: 'elsewhere' },
  { id: 'wrong', scope: 'public', body: 'VRChatでは別のAvatarにもPhysBonesの制限がある。', guildId: 'test' },
] as const;

async function run<T>(action: (knowledge: ReturnType<typeof createKnowledge>) => Promise<T>, include = true) {
  const dir = mkdtempSync(join(tmpdir(), 'public-knowledge-'));
  const path = join(dir, 'trial.sqlite');
  const transport = {
    inspect: async () => 'allow' as const,
    fetch: async (url: string) => {
      const row = corrections.find(x => ('url' in x ? x.url : 'https://example.org/' + x.id) === url);
      if (!row) return { kind: 'failed' as const };
      return { kind: 'body' as const, title: 'title' in row ? row.title : row.id,
        body: row.body, fetchedAt: new Date(now - 2000).toISOString() };
    },
  };
  try {
    const first = new SqliteClient({ path });
    try {
      assert.ok(first.applyMigrations().ok);
      const write = createKnowledge(first, transport);
      for (const row of corrections) {
        if (!include && row.id === 'same') continue;
        const url = 'url' in row ? row.url : 'https://example.org/' + row.id;
        const result = await write.save({ guildId: row.guildId, channelId: 'ingest', userId: 'submitter',
          text: url + ' を保存して', scope: row.scope });
        assert.equal(result.status, 'saved');
      }
    } finally { first.close(); }
    const second = new SqliteClient({ path });
    try { return await action(createKnowledge(second, transport)); }
    finally { second.close(); }
  } finally { rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 150 }); }
}

// VRC.02.02-01 前提 一次資料を別の公開場所で保存 もし 離れて出る用語で探す ならば 同じ出典と根拠が得られる
for (const mode of ['named','chat','research'] as const) {
  test('K1 複数の語を含む同じ公開資料を取り出す ' + mode, () => run(async knowledge => {
    const hit = await knowledge.recall({ ...viewer, mode, query, destination: 'public', allowedChannels: [], limit: 1 });
    assert.deepEqual(hit.sources, [related]);
    assert.match(hit.reply, /Show Avatar でも上限は変わらない/);
    assert.doesNotMatch(hit.reply, /CANARY/);
    assert.equal(hit.total, 1);
  }));
}

async function chat(knowledge: ReturnType<typeof createKnowledge>, age: number) {
  const messages: string[] = [];
  const engine = new ChatSearchEngine({allowedGuildIds: ['test'], allowedChannelIds: ['chat'],
    dictRev: 'test', permissionEpoch: 1, cooldownMs: 5000, deadlineMs: 8000, ftsMaxAgeMs: age}, {
    nowMs: () => now, fts: buildVisibleFtsPort(knowledge), reservations: new InMemoryPublishReservationStore(),
    getLatestState: () => ({visibility:'public',sourceDeleted:false,sourceVersion:1,followupsAfterSource:[]}),
    decision: {decide: async () => Result.ok({route:'open_fact',referent:'c0',focus:'exception',confidence:1,provider:'mock',latencyMs:0})},
    search: {search: async () => Result.err('empty_results')}, reader: {read:async () => Result.err('fetch_failed')},
    answer: {compose: async r => Result.ok({text:r.evidence.excerpt,citedEvidenceIds:[r.evidence.evidenceId],model:'offline:free',latencyMs:0})},
    publish: {publish: async p => { messages.push(p.content);return {status:'sent',messageId:'receipt',latencyMs:0}; }},
  });
  const trace = await engine.process({...viewer,authorId:'reader',at:now,id:'q',version:1,visibility:'public',
    authorClass:'human', text:'QuestでShow Avatar押すとPhysBonesも戻るんだっけ？'}, []);
  return { trace, messages };
}

// VRC.02.02-02 前提 公開資料と範囲外の同名資料がある もし 雑談の疑問が出る ならば 許可された根拠だけを返す
test('K2 保存資料を雑談の質問から引いて原文に戻れる', () => run(async knowledge => {
  const { trace, messages } = await chat(knowledge, 60_000);
  assert.deepEqual(messages, [body + '\n出典: ' + related]);
  assert.equal(trace.calls.W, 0);
  assert.deepEqual(trace.sourceUrls, [related]);
}));

test('公開範囲外と単語が一部だけ重なる別記事は採用しない', () => run(async knowledge => {
  const { trace, messages } = await chat(knowledge, 60_000);
  assert.equal(trace.action, 'silent');
  assert.deepEqual(messages, []);
}, false));
test('古い知見を出典にしない', () => run(async knowledge => {
  const { trace, messages } = await chat(knowledge, 1000);
  assert.equal(trace.calls.W, 1);
  assert.deepEqual(messages, []);
}));
