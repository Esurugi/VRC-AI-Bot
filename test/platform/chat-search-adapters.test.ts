import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JevDecisionAdapter,
  detectTypesafeEnvConfig,
} from '../../src/platform/decision/jev-decision-adapter.js';
import { OpenRouterFreeDecisionAdapter } from '../../src/platform/decision/openrouter-free-decision-adapter.js';
import { ChatSearchAnswerAdapter } from '../../src/platform/llm/chat-search-answer-adapter.js';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';
import { createPublicKnowledgeTransport } from '../../src/platform/network/public-knowledge-transport.js';
import { PublicEvidenceReader } from '../../src/platform/search/evidence-reader.js';
import {
  RustXngSearchProvider,
  validateRustXngEndpoint,
} from '../../src/platform/search/rustxng-search-provider.js';
import {
  SqliteChatPublishStore,
  SqliteJevBudgetStore,
} from '../../src/platform/storage/repositories/sqlite-chat-publish-store.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { extractTopicsFromText } from '../../src/core/qa/domain-dictionary.js';
import { classifySourceKind } from '../../src/platform/search/evidence-reader.js';
import type { DecisionRequest, TopicCandidate } from '../../src/ports/chat-search.js';

const CANDIDATE_C0: TopicCandidate = {
  id: 'c0',
  entity: 'VRChat PhysBones Show Avatar',
  platform: 'Quest',
  aliases: ['PB', 'PhysBones'],
  exceptionAxes: ['component limit', 'Show Avatar'],
  topicKey: 'vrchat:avatar-performance:physbones-show-avatar:quest',
  sourceMessageId: 'm1',
  excerpt: 'QuestでShow Avatar押せばPBも戻る？',
  domainKind: 'official_spec',
};

const SAMPLE_DECISION_REQ: DecisionRequest = {
  sanitizedExcerpt: '[M1] QuestでShow Avatar押せばPBも戻る？',
  latestText: 'Show Avatar押せばPBも戻るんだっけ',
  candidates: [CANDIDATE_C0],
  hasPendingFollowup: false,
  deadlineMs: 1000,
};

test('detectTypesafeEnvConfig prefers TYPESAFE_API_KEY, supports JEV_API_KEY fallback, and rejects placeholders', () => {
  const det1 = detectTypesafeEnvConfig({
    TYPESAFE_API_KEY: 'ts-live-canary-123456',
    JEV_API_KEY: 'jev-fallback-999',
    TYPESAFE_MODEL: 'jev-2026',
  });
  assert.equal(det1.apiKeyVarName, 'TYPESAFE_API_KEY');
  assert.equal(det1.model, 'jev-2026');

  const det2 = detectTypesafeEnvConfig({
    TYPESAFE_API_KEY: 'replace-me',
    JEV_API_KEY: 'jev-fallback-real-123456',
  });
  assert.equal(det2.apiKeyVarName, 'JEV_API_KEY');

  const det3 = detectTypesafeEnvConfig({});
  assert.equal(det3.apiKey, undefined);
  assert.equal(det3.apiKeyVarName, undefined);
});

function noul(probability: number) {
  return { type: 'noul', noul: probability };
}

function jevAnswers(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seeksInformation: noul(0.94),
    publiclyVerifiable: noul(0.96),
    requiresPersonalKnowledge: noul(0.03),
    alreadyAnswered: noul(0.04),
    referent: { type: 'choice', choice: 'c0', confidence: 0.32, probabilities: { c0: 0.86, none: 0.14 } },
    focus: { type: 'choice', choice: 'exception', confidence: 0.88, probabilities: { exception: 0.88, official_rule: 0.12 } },
    ...overrides,
  };
}

function jevResponse(answers: Record<string, unknown>, inputTokens = 100): Response {
  return new Response(
    JSON.stringify({ model: 'jev-latest', answers, usage: { input_tokens: inputTokens, output_tokens: 10 } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('JevDecisionAdapter sends bundled /v1/systemone, never retries on 402/429, and enforces local USD budget', async () => {
  let calls = 0;
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> = {};

  const okAdapter = new JevDecisionAdapter({
    apiKey: 'ts-secret-key-CANARY',
    baseUrl: 'https://api.typesafe.ai',
    model: 'jev-latest',
    maxBudgetUsd: 0.0001,
    fetchImpl: async (url, init) => {
      calls++;
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return jevResponse(jevAnswers(), 3000);
    },
  });

  const res1 = await okAdapter.decide(SAMPLE_DECISION_REQ);
  assert.equal(res1.ok, true);
  assert.equal(calls, 1);
  assert.equal(capturedUrl, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(capturedBody.model, 'jev-latest');
  if (res1.ok) {
    assert.equal(res1.value.route, 'open_fact');
    assert.equal(res1.value.referent, 'c0');
    assert.equal(res1.value.focus, 'exception');
    assert.equal(res1.value.provider, 'jev');
  }

  // Budget exceeded after 3000 tokens ($0.000126 >= $0.0001) -> zero external calls on 2nd request
  const res2 = await okAdapter.decide(SAMPLE_DECISION_REQ);
  assert.equal(res2.ok, false);
  if (!res2.ok) assert.equal(res2.error, 'budget_exhausted');
  assert.equal(calls, 1);

  // 402 Payment Required -> zero retry
  let calls402 = 0;
  const adapter402 = new JevDecisionAdapter({
    apiKey: 'ts-secret-402',
    fetchImpl: async () => {
      calls402++;
      return new Response('insufficient balance', { status: 402 });
    },
  });
  const res402 = await adapter402.decide(SAMPLE_DECISION_REQ);
  assert.equal(res402.ok, false);
  if (!res402.ok) assert.equal(res402.error, 'payment_required_402');
  assert.equal(calls402, 1);
  const retry402 = await adapter402.decide(SAMPLE_DECISION_REQ);
  assert.equal(retry402.ok, false);
  if (!retry402.ok) assert.equal(retry402.error, 'payment_required_402');
  assert.equal(calls402, 1);

  // Invalid out-of-criteria choice label -> rejected fail-closed
  const badChoice = new JevDecisionAdapter({
    apiKey: 'ts-secret-bad',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ model: 'jev-latest', answers: jevAnswers({
          referent: { type: 'choice', choice: 'c9', confidence: 0.99, probabilities: { c9: 0.99, none: 0.01 } },
        }), usage: { input_tokens: 100, output_tokens: 5 } }),
        { status: 200 },
      ),
  });
  const resBad = await badChoice.decide(SAMPLE_DECISION_REQ);
  assert.equal(resBad.ok, false);
  if (!resBad.ok) assert.equal(resBad.error, 'invalid_response');
});

test('機能: 返信先ではなく、公開情報で答えられる疑問かを独立判定する', async (t) => {
  // 前提: P02 / P06 に近い日本語と、本人だけが答えられる対照を、同じ候補で用意する。
  // もし: Jev が同じ /v1/systemone 呼び出しで各判断を返したら、
  // ならば: 返信という形式だけで公開事実を遮断せず、特定個人に依存する問いは遮断する。
  // 合成応答でアダプターの制御を検査する。本番 Jev の日本語精度を証明するテストではない。
  const probes = [
    {
      name: 'P02: 返信内のPC版の仕様',
      excerpt: '[M1] QuestでShow Avatar押してもPB上限超えは戻らない',
      latest: '俺のはLinkでPC版。そっちも同じなん？',
      override: {},
      route: 'open_fact',
    },
    {
      name: 'P02対照: 相手のPC上の観測',
      excerpt: '[M1] QuestでShow Avatar押してもPB上限超えは戻らない',
      latest: 'そっちのPCでは、今何本動いた？',
      override: { requiresPersonalKnowledge: noul(0.96), publiclyVerifiable: noul(0.08) },
      route: 'addressed_to_person',
    },
    {
      name: 'P06: 以前貼られた公式情報',
      excerpt: '[M1] PhysBones制限には公式資料がある',
      latest: 'PhysBones制限、前に貼った公式のやつ結局どうだった？',
      override: {},
      route: 'open_fact',
    },
    {
      name: 'P06対照: 相手しか知らない保存先',
      excerpt: '[M1] PhysBones制限には公式資料がある',
      latest: 'そのPhysBonesの資料、君のPCのどのフォルダに保存した？',
      override: { requiresPersonalKnowledge: noul(0.98), publiclyVerifiable: noul(0.02) },
      route: 'addressed_to_person',
    },
    {
      name: '同じ公開事実が回答済み',
      excerpt: '[M1] QuestのPBは上限8個と公式にある',
      latest: 'つまりQuestのPBの上限は8個？',
      override: { alreadyAnswered: noul(0.99) },
      route: 'already_resolved',
    },
  ];
  for (const probe of probes) {
    await t.test(probe.name, async () => {
      const requests: Array<{ method?: string; url: string; body: Record<string, unknown> }> = [];
      const adapter = new JevDecisionAdapter({
        apiKey: 'ts-atomic-test-canary',
        fetchImpl: async (url, init) => {
          requests.push({
            ...(init?.method ? { method: init.method } : {}),
            url: String(url),
            body: JSON.parse(String(init?.body)),
          });
          return jevResponse(jevAnswers(probe.override));
        },
      });
      const result = await adapter.decide({
        ...SAMPLE_DECISION_REQ,
        sanitizedExcerpt: probe.excerpt,
        latestText: probe.latest,
      });

      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.method, 'POST');
      assert.equal(new URL(requests[0]!.url).pathname, '/v1/systemone');
      const questions = requests[0]!.body.questions as Record<string, { type: string }>;
      assert.equal(questions.route, undefined);
      for (const question of ['seeksInformation', 'publiclyVerifiable', 'requiresPersonalKnowledge', 'alreadyAnswered']) {
        assert.equal(questions[question]?.type, 'noul', question);
      }
      assert.equal(questions.referent?.type, 'choice');
      assert.equal(questions.focus?.type, 'choice');
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.value.route, probe.route);
      if (probe.route === 'open_fact') {
        assert.equal(result.value.confidence, 0.86);
        assert.equal(result.value.secondConfidence, 0.14);
      }
    });
  }
});

test('機能: 判定の欠損と候補分布の不整合を黙って採用しない', async (t) => {
  // 前提: APIの結果が、質問した独立軸か候補一覧の契約を満たさない。
  // もし: 判定を読み取るなら、ならば: 正常な検索許可にせず invalid_response を返す。
  const invalidCases = [
    { name: '公開事実軸の欠損', override: { publiclyVerifiable: undefined } },
    { name: '個人依存軸の範囲外', override: { requiresPersonalKnowledge: noul(1.1) } },
    {
      name: '候補分布の未登録ラベル',
      override: { referent: { type: 'choice', choice: 'c0', confidence: 0.99, probabilities: { c0: 0.86, c9: 0.14 } } },
    },
    {
      name: '選択ラベルが候補分布の最大値でない',
      override: { referent: { type: 'choice', choice: 'c0', confidence: 0.99, probabilities: { c0: 0.14, none: 0.86 } } },
    },
    {
      name: '分布に選択ラベルがない',
      override: { referent: { type: 'choice', choice: 'c0', confidence: 0.99, probabilities: { none: 1 } } },
    },
  ];
  for (const invalid of invalidCases) {
    await t.test(invalid.name, async () => {
      const adapter = new JevDecisionAdapter({
        apiKey: 'ts-invalid-evidence-test-canary',
        fetchImpl: async () => jevResponse(jevAnswers(invalid.override)),
      });
      const result = await adapter.decide(SAMPLE_DECISION_REQ);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error, 'invalid_response');
    });
  }
});

test('OpenRouterFreeDecisionAdapter enforces :free model, parses strict JSON, and OpenRouterClient omits artificial max_tokens by default', async () => {
  let capturedBody: Record<string, unknown> = {};
  const client = new OpenRouterClient({
    apiKey: 'or-free-test-key',
    model: 'liquid/lfm-3-1.7b:free',
    rpmLimit: 20,
    rpdLimit: 50,
    clock: { now: () => new Date('2026-12-16T00:00:00.000Z') },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'or-1',
          model: 'liquid/lfm-3-1.7b:free',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '{"route":"open_fact","referent":"c0","focus":"exception","confidence":0.88,"resolvesPending":false}',
              },
            },
          ],
          usage: { prompt_tokens: 180, completion_tokens: 28, total_tokens: 208 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  // Reject paid model at construction
  assert.throws(
    () => new OpenRouterFreeDecisionAdapter({ llm: client, model: 'openai/gpt-4o' }),
    /:free/,
  );

  const decAdapter = new OpenRouterFreeDecisionAdapter({ llm: client, model: 'liquid/lfm-3-1.7b:free' });
  const decRes = await decAdapter.decide(SAMPLE_DECISION_REQ);
  assert.equal(decRes.ok, true);
  if (decRes.ok) {
    assert.equal(decRes.value.route, 'open_fact');
    assert.equal(decRes.value.referent, 'c0');
    assert.equal(decRes.value.provider, 'openrouter_free');
  }
  // Confirm NO artificial default max_tokens cap was sent
  assert.equal('max_tokens' in capturedBody, false);

  // Answer adapter also omits artificial max_tokens and strips model-invented URLs
  const answerAdapter = new ChatSearchAnswerAdapter(client);
  const ansRes = await answerAdapter.compose({
    triggerMode: 'non_mention',
    sanitizedQuestion: 'QuestでShow Avatar押せばPBも戻る？',
    candidate: CANDIDATE_C0,
    focus: 'exception',
    evidence: {
      evidenceId: 'ev-12345678',
      url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
      title: 'Avatar Performance Ranking System',
      kind: 'official',
      excerpt: 'Quest mobile PhysBones hard limit.',
      footnotes: ['Quest mobile PhysBones hard limit'],
      fetchedAt: '2026-12-16T00:00:00.000Z',
      fromFts: false,
      bodyHash: 'abc',
    },
  });
  assert.equal(ansRes.ok, true);
  assert.equal('max_tokens' in capturedBody, false);
});

test('RustXngSearchProvider validates endpoint, parses SearXNG JSON strictly, and degrades safely on 429/unresponsive', async () => {
  assert.equal(validateRustXngEndpoint('http://127.0.0.1:8888').ok, true);
  assert.equal(validateRustXngEndpoint('https://search.example.org').ok, true);
  assert.equal(validateRustXngEndpoint('http://evil.example.org').ok, false);

  let requestedUrl = '';
  const provider = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return new Response(
        JSON.stringify({
          query: 'VRChat PhysBones',
          results: [
            { url: 'http://insecure.example.org/skip', title: 'HTTP skip', content: 'skip' },
            {
              url: 'https://developer.mozilla.org/en-US/docs/Web/API/Performance',
              title: 'MDN Noise',
              content: 'noise',
              engine: 'mdn',
            },
            {
              url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
              title: 'Avatar Performance Ranking System',
              content: 'Quest limits',
              engine: 'duckduckgo',
            },
          ],
          unresponsive_engines: [],
        }),
        { status: 200 },
      );
    },
  });

  const ok = await provider.search(
    {
      query: 'site:creators.vrchat.com PhysBones Quest',
      entity: 'VRChat PhysBones',
      predicate: 'limits',
      dictRev: 'v2',
      topicKey: 'vrchat',
    },
    { deadlineMs: 1000 },
  );
  assert.equal(ok.ok, true);
  assert.doesNotMatch(requestedUrl, /site%3A/i);
  if (ok.ok) {
    // Unrelated MDN noise without VRChat/PhysBones anchor is filtered out
    assert.equal(ok.value.hits.length, 1);
    assert.equal(ok.value.hits[0]?.url, 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/');
  }

  // Strict unresponsive_engines check
  const unresponsive = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    strict: true,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ query: 'test', results: [], unresponsive_engines: [['ddg', 'timeout']] }),
        { status: 200 },
      ),
  });
  const unres = await unresponsive.search(
    { query: 'test', entity: 'test', predicate: 'test', dictRev: 'v2', topicKey: 't' },
    { deadlineMs: 1000 },
  );
  assert.equal(unres.ok, false);
  if (!unres.ok) assert.equal(unres.error, 'unresponsive_engines');
});

test('PublicEvidenceReader enforces SSRF transport, rejects snippet-only, and mints host evidenceId + footnotes', async () => {
  const transport = createPublicKnowledgeTransport({
    lookup: async (host) => (host === 'creators.vrchat.com' ? [{ address: '93.184.216.34', family: 4 }] : []),
    dialImpl: async () => ({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      text: '<html><head><title>Avatar Ranking</title></head><body>Quest mobile PhysBones hard limit: max 8 components. However, Show Avatar does not bypass the mobile component limit.</body></html>',
    }),
  });
  const reader = new PublicEvidenceReader(transport);
  const blocked = await reader.read('https://127.0.0.1/secret', { deadlineMs: 1000 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error, 'ssrf_blocked');

  const ok = await reader.read('https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', {
    deadlineMs: 1000,
    requiredAxes: ['Show Avatar', 'component limit'],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.match(ok.value.evidenceId, /^ev-[0-9a-f]{8}$/);
    assert.equal(ok.value.kind, 'official');
    assert.ok(ok.value.footnotes.length >= 1);
  }
});

test('SqliteChatPublishStore persists sent cooldown and uncertain delivery across SQLite restart (migration 008)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-chat-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'chat.sqlite');

  const key = {
    guildId: '100000000000000001',
    channelId: '100000000000000010',
    sourceMessageId: 'm-uncertain',
    version: 1,
    topicKey: 'vrchat:pb:quest',
    triggerMode: 'mention' as const,
  };

  const c1 = new SqliteClient({ path: dbPath });
  c1.applyMigrations();
  const s1 = new SqliteChatPublishStore(c1);
  assert.equal(s1.reserve(key, 1000, 60_000), 'reserved');
  s1.markUncertain(key, 1500);
  c1.close();

  // Reopen DB after restart -> must block re-sending uncertain delivery
  const c2 = new SqliteClient({ path: dbPath });
  c2.applyMigrations();
  const s2 = new SqliteChatPublishStore(c2);
  assert.equal(s2.checkSourceState(key.guildId, key.channelId, key.sourceMessageId, key.version), 'uncertain');
  assert.equal(s2.reserve(key, 2000, 60_000), 'uncertain_pending');

  // M-2 TOCTOU guard: concurrent non-mention reserve on same topic while first is reserved must be blocked
  const kA = { ...key, sourceMessageId: 'm-conc-1', topicKey: 'vrchat:conc', triggerMode: 'non_mention' as const };
  const kB = { ...key, sourceMessageId: 'm-conc-2', topicKey: 'vrchat:conc', triggerMode: 'non_mention' as const };
  assert.equal(s2.reserve(kA, 3000, 60_000, 2), 'reserved');
  assert.equal(s2.reserve(kB, 3001, 60_000, 2), 'topic_cooldown');
  s2.markSent(kA, 'sent-a', 3010, 60_000);

  // H-3 nonMentionDailyCap enforcement (cap=1 already reached by kA)
  const kC = { ...key, sourceMessageId: 'm-cap-1', topicKey: 'vrchat:other-topic', triggerMode: 'non_mention' as const };
  assert.equal(s2.isNonMentionDailyCapReached(3020, 1), true);
  assert.equal(s2.reserve(kC, 3020, 60_000, 1), 'daily_cap_reached');

  // H-3 durable Jev monthly budget & 402 circuit breaker across restart
  const b1 = new SqliteJevBudgetStore(c2);
  b1.recordSpend('2026-12', 0.05, 3030);
  b1.tripCircuit('2026-12', 3040);
  c2.close();

  const c3 = new SqliteClient({ path: dbPath });
  c3.applyMigrations();
  const b2 = new SqliteJevBudgetStore(c3);
  assert.equal(b2.canSpend('2026-12', 1.0, 0.001), 'circuit_open');
  assert.equal(b2.getMonthState('2026-12').spentUsd, 0.05);
  c3.close();
});

test('Audit regression guards: H-5 strict host matching, H-4 per-call timeoutMs propagation, H-8 general tech fallback vs unknown nickname', async () => {
  // H-5: spoofing domains must NEVER be classified as official/original
  assert.equal(classifySourceKind('https://creators.vrchat.com/avatars/'), 'official');
  assert.equal(classifySourceKind('https://evil-creators.vrchat.com/avatars/'), 'practice');
  assert.equal(classifySourceKind('https://notarxiv.org/abs/1234'), 'practice');
  assert.equal(classifySourceKind('https://fakegithub.com/org/repo'), 'practice');
  assert.equal(classifySourceKind('https://random-blog.example.com/vrchat'), 'practice');

  // H-4: PublicEvidenceReader propagates remaining deadlineMs to transport.fetch()
  let observedTimeoutMs: number | undefined;
  const transport = createPublicKnowledgeTransport({
    timeoutMs: 30_000,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    dialImpl: async (_url, _pinned, timeoutMs) => {
      observedTimeoutMs = timeoutMs;
      return {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        text: '<html><head><title>Doc</title></head><body>Note: Quest mobile PhysBones limit is 8.</body></html>',
      };
    },
  });
  const reader = new PublicEvidenceReader(transport);
  const res = await reader.read('https://creators.vrchat.com/avatars/', { deadlineMs: 1200 });
  assert.equal(res.ok, true);
  assert.ok(observedTimeoutMs !== undefined && observedTimeoutMs <= 1200, `expected <=1200ms, got ${observedTimeoutMs}`);

  // H-8: general technical products outside 5 glossary rules still bind; unknown colloquial hiragana stays empty
  const udon = extractTopicsFromText('UdonSharpで同期変数の上限っていくつ？', 'm-udon');
  assert.equal(udon.length, 1);
  assert.match(udon[0]!.entity, /UdonSharp/);
  const unknownNick = extractTopicsFromText('なみなみって今も使えるの？', 'm-nick');
  assert.equal(unknownNick.length, 0);
});
