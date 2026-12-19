import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKnowledge } from '../../src/app/phase2-knowledge.js';
import { matchPublicArticle } from '../../src/app/public-article.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';

// VRC.02.02-01 画面の先頭で数値を見つけても、後の変更と対象を原文の末尾まで確かめる。
for (const [query, body, expected] of [
  ['上限', '星雲観測会の定員は12名。現在は20名に変更。', '20名'],
  ['上限', '星雲観測会の定員は12名。変更後の定員は20名です。', '20名'],
  ['上限', '星雲観測会の定員は12名。現在の定員は未定です。', undefined],
  ['上限', '星雲観測会の定員は12名\nではありません。', undefined],
  ['上限', '星雲観測会の上限は未定。送迎車の定員は4名。訂正：正しくは6名です。', undefined],
  ['上限', '星雲観測会の定員は未定。\n【木彫り体験会】\n参加定員は6名です。', undefined],
  ['上限', '参加定員は20名です。', '20名'],
  ['上限', '定員は12名。上記の数字は間違いです。', undefined],
  ['参加条件', '参加条件：', undefined],
  ['上限', '定員は12名。※正しい定員は20名です。', '20名'],
  ['上限', '定員は20名。参加費は未定です。', '20名'],
  ['上限', '# 星雲観測会\n定員は20名です。', '20名'],
  ['参加方法', '参加方法：', undefined],
  ['上限', '定員は12名。今は未定です。', undefined],
  ['上限', '定員は12名。定員は20名。', undefined],
  ['参加費', '木彫り体験会の案内。参加費は500円。', undefined],
  ['参加費', '参加費は500円です。', '500円'],
  ['参加費', '参加費は500円です。定員は未定です。', '500円'],
  ['締切', '締切は5月10日。定員は未定です。', '5月10日'],
  ['記事に何名までって書いてある', '会場は屋外です。', undefined],
  ['参加方法', '参加方法は後日発表。', undefined],
] as const) {
  test('資料の記述 ' + body, async t => {
    const client = new SqliteClient({path: ':memory:'});
    t.after(() => client.close());
    assert.ok(client.applyMigrations().ok);
    const now = Date.parse('2026-12-14T03:00:00Z');
    const knowledge = createKnowledge(client, { inspect: async () => 'allow',
      fetch: async () => ({ kind: 'body', title: '星雲観測会の案内', body, fetchedAt: new Date(now).toISOString() }) });
    const place = { guildId: 'test', channelId: 'room' };
    const saved = await knowledge.save({ ...place, userId: 'u', scope: 'public', text: 'https://example.org/event を保存して' });
    assert.equal(saved.status, 'saved');
    const hit = matchPublicArticle(knowledge, { ...place, version: 1, id: 'q', authorClass: 'human', authorId: 'guest',
      mentionsBot: true, text: '星雲観測会の' + query + '？', at: now, visibility: 'public' }, now, 1000);
    if (expected) {
      assert.ok(hit && hit.evidence.body.includes(expected));
      assert.ok(!hit.evidence.body.includes('12名'));
    } else assert.equal(hit, undefined);
  });
}
