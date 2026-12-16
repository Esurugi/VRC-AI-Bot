import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileSearchQuery, extractTopicsFromText, toIndexedCandidates } from '../../src/core/qa/domain-dictionary.js';
import { acquireVerifiedEvidence } from '../../src/core/qa/evidence-pipeline.js';
import { JevDecisionAdapter } from '../../src/platform/decision/jev-decision-adapter.js';
import { ChatSearchAnswerAdapter, TIRAPIKO_TONE_B_SYSTEM_PROMPT } from '../../src/platform/llm/chat-search-answer-adapter.js';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';
import { createPublicKnowledgeTransport } from '../../src/platform/network/public-knowledge-transport.js';
import { PublicEvidenceReader } from '../../src/platform/search/evidence-reader.js';
import { RustXngSearchProvider } from '../../src/platform/search/rustxng-search-provider.js';
import type { DecisionRequest, TopicCandidate } from '../../src/ports/chat-search.js';

test('RustXNG g5: Google系エンジン指定を拒否し、非Google設定ファイルにもGoogle系を含めない', () => {
  assert.throws(
    () =>
      new RustXngSearchProvider({
        endpoint: 'http://127.0.0.1:8888',
        engines: ['yahoo', 'google'],
      }),
    /google/i,
  );
  assert.throws(
    () =>
      new RustXngSearchProvider({
        endpoint: 'http://127.0.0.1:8888',
        engines: ['google_news'],
      }),
    /google/i,
  );

  const toml = readFileSync(resolve('config/rustxng-non-google.toml'), 'utf8');
  const activeLines = toml
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(activeLines, /google/i);
  assert.match(activeLines, /name\s*=\s*"yahoo"/);
  assert.match(activeLines, /name\s*=\s*"keenable"/);
  assert.match(activeLines, /name\s*=\s*"naver"/);
});

test('RustXNG g5: AI Usage Disclosure公式ページを通し、Performance RanksをPhysBones単体より優先する', async () => {
  const aiText = 'VRChatのAIタグとストア掲載の表示と検索、同じ仕様だっけ';
  const aiCand = toIndexedCandidates(extractTopicsFromText(aiText, 'm1'))[0]!;
  const aiCompiled = compileSearchQuery(aiCand, 'official_rule', aiText);

  const aiProvider = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              url: 'https://dev.to/example/vrchat-ai-disclosure',
              title: 'Third-party AI disclosure article',
              content: 'opinion',
              engine: 'naver',
            },
            {
              url: 'https://creators.vrchat.com/worlds/ai-usage-disclosure',
              title: 'AI Usage Disclosure | VRChat Creation',
              content: 'Before you can upload a world, you must tell VRChat whether you used generative AI.',
              engine: 'keenable',
            },
          ],
        }),
        { status: 200 },
      ),
  });

  const aiRes = await aiProvider.search(aiCompiled, { deadlineMs: 1000 });
  assert.equal(aiRes.ok, true);
  if (aiRes.ok) {
    assert.equal(aiRes.value.hits[0]?.url, 'https://creators.vrchat.com/worlds/ai-usage-disclosure');
  }

  const pbText = 'QuestでVery PoorってShow Avatar押せばPBも戻るんだっけ';
  const pbCand = toIndexedCandidates(extractTopicsFromText(pbText, 'm2'))[0]!;
  const pbCompiled = compileSearchQuery(pbCand, 'exception', pbText);

  const pbProvider = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              url: 'https://creators.vrchat.com/common-components/physbones/',
              title: 'PhysBones | VRChat Creation',
              content: 'PhysBones component settings.',
              engine: 'naver',
            },
            {
              url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
              title: 'Performance Ranks | VRChat Creation',
              content: 'Quest Show Avatar mobile performance limits.',
              engine: 'yahoo',
            },
          ],
        }),
        { status: 200 },
      ),
  });

  const pbRes = await pbProvider.search(pbCompiled, { deadlineMs: 1000 });
  assert.equal(pbRes.ok, true);
  if (pbRes.ok) {
    assert.equal(
      pbRes.value.hits[0]?.url,
      'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
    );
  }
});

test('EvidencePipeline g5: 先頭ヒットが外部ブログでも後続の公式ドメイン候補をR=1で優先選択する（未知ホストは昇格しない）', async () => {
  const pbText = 'QuestでShow Avatar押せばPBも戻るんだっけ';
  const candidate = toIndexedCandidates(extractTopicsFromText(pbText, 'm1'))[0]!;
  const compiled = compileSearchQuery(candidate, 'exception', pbText);
  const officialUrl = 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/';
  const reads: string[] = [];

  const result = await acquireVerifiedEvidence({
    guildId: 'g1',
    channelId: 'c1',
    candidate,
    focus: 'exception',
    compiled,
    ftsMaxAgeMs: 60_000,
    nowMs: () => 1000,
    remainingMs: () => 5000,
    checkFreshness: () => undefined,
    recordExternalCall: () => {},
    recordFtsCall: () => {},
    recordStageLatency: () => {},
    fts: { lookup: async () => [] },
    search: {
      search: async () => ({
        ok: true,
        value: {
          provider: 'rustxng',
          strictVerified: true,
          latencyMs: 100,
          hits: [
            { url: 'https://evil-creators.vrchat.com/avatars/fake', title: 'Spoof', snippet: 'fake' },
            { url: 'https://blog.example.org/vrchat-pb', title: 'Blog', snippet: 'blog' },
            { url: officialUrl, title: 'Performance Ranks', snippet: 'Quest limits' },
          ],
        },
      }),
    },
    reader: {
      read: async (url) => {
        reads.push(url);
        return {
          ok: true,
          value: {
            evidenceId: 'ev-official',
            url,
            title: 'Performance Ranks',
            kind: 'official',
            excerpt: 'Quest mobile PhysBones hard limit.',
            footnotes: ['Show Avatar does not bypass mobile component limits.'],
            fetchedAt: new Date(1000).toISOString(),
            fromFts: false,
            bodyHash: 'h1',
          },
        };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(reads, [officialUrl]);
});

test('PublicEvidenceReader g5: article優先抽出と長文ページ後半のrequiredAxes抜粋をexcerptに含める', async () => {
  const filler = 'Introductory overview sentence about VRChat avatars and general optimization practices. '.repeat(60);
  const html = `
    <html>
      <head><title>Performance Ranks | VRChat Creation</title></head>
      <body>
        <nav>Skip to main content Sidebar Navigation Link A Link B Link C</nav>
        <article>
          <h1>Performance Ranks</h1>
          <p>${filler}</p>
          <h2>Mobile Avatar Component Limits</h2>
          <p>On Quest mobile devices, PhysBones components have a hard limit of 8 components and 64 transforms. Even if you press Show Avatar, exceeding components remain disabled.</p>
        </article>
      </body>
    </html>
  `;
  const transport = createPublicKnowledgeTransport({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    dialImpl: async () => ({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      text: html,
    }),
  });

  const reader = new PublicEvidenceReader(transport);
  const res = await reader.read('https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', {
    deadlineMs: 1000,
    requiredAxes: ['Show Avatar', 'component limit', 'Quest'],
    expectedKind: 'official',
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.doesNotMatch(res.value.excerpt, /Sidebar Navigation/);
    assert.match(res.value.excerpt, /8 components and 64 transforms/);
    assert.match(res.value.excerpt, /Show Avatar/);
    assert.ok(res.value.excerpt.length <= 2400);
  }
});

test('JevDecisionAdapter g5: P02/P03/P06相当の中間確率でopen_factを救済しつつ個人依存・解決済み・雑談は厳格遮断する', async () => {
  const candidate: TopicCandidate = {
    id: 'c0',
    entity: 'VRChat PhysBones Show Avatar',
    platform: 'PC',
    aliases: ['PB', 'PhysBones'],
    exceptionAxes: ['Show Avatar'],
    topicKey: 'vrchat:avatar-performance:physbones-show-avatar:pc',
    sourceMessageId: 'm1',
    excerpt: '俺のはLinkでPC版。そっちも同じなん？',
    domainKind: 'official_spec',
  };
  const req: DecisionRequest = {
    sanitizedExcerpt: '[M1] QuestでShow Avatar押してもPB上限超えは戻らないんだよね\n[M2] 俺のはLinkでPC版。そっちも同じなん？',
    latestText: '俺のはLinkでPC版。そっちも同じなん？',
    candidates: [candidate],
    hasPendingFollowup: false,
    deadlineMs: 1000,
  };

  let capturedQuestions: Record<string, unknown> = {};
  const runWith = async (noulVals: { seek: number; pub: number; person: number; ans: number }) => {
    const adapter = new JevDecisionAdapter({
      apiKey: 'ts-g5-canary',
      fetchImpl: async (_u, init) => {
        capturedQuestions = (JSON.parse(String(init?.body)) as { questions: Record<string, unknown> }).questions;
        return new Response(
          JSON.stringify({
            model: 'jev-latest',
            usage: { input_tokens: 500, output_tokens: 10 },
            answers: {
              seeksInformation: { type: 'noul', noul: noulVals.seek },
              publiclyVerifiable: { type: 'noul', noul: noulVals.pub },
              requiresPersonalKnowledge: { type: 'noul', noul: noulVals.person },
              alreadyAnswered: { type: 'noul', noul: noulVals.ans },
              referent: { type: 'choice', choice: 'c0', confidence: 0.9, probabilities: { c0: 0.94, none: 0.06 } },
              focus: { type: 'choice', choice: 'version', confidence: 0.8, probabilities: { version: 0.8, official_rule: 0.2 } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    return adapter.decide(req);
  };

  // Moderate open-fact band (like P02/P06 after prompt clarity) -> open_fact
  const openRes = await runWith({ seek: 0.92, pub: 0.64, person: 0.38, ans: 0.2 });
  assert.equal(openRes.ok, true);
  if (openRes.ok) assert.equal(openRes.value.route, 'open_fact');

  // Verify clarified criteria exist in outgoing questions
  const qStr = JSON.stringify(capturedQuestions);
  assert.match(qStr, /previously shared|shared official/i);
  assert.match(qStr, /unverified guess|assumption/i);

  // Guard rails MUST remain strict
  const personRes = await runWith({ seek: 0.9, pub: 0.2, person: 0.78, ans: 0.05 });
  assert.equal(personRes.ok, true);
  if (personRes.ok) assert.equal(personRes.value.route, 'addressed_to_person');

  const resolvedRes = await runWith({ seek: 0.9, pub: 0.9, person: 0.05, ans: 0.78 });
  assert.equal(resolvedRes.ok, true);
  if (resolvedRes.ok) assert.equal(resolvedRes.value.route, 'already_resolved');

  const socialRes = await runWith({ seek: 0.22, pub: 0.9, person: 0.05, ans: 0.05 });
  assert.equal(socialRes.ok, true);
  if (socialRes.ok) assert.equal(socialRes.value.route, 'social');
});

test('OpenRouterClient g5: 明示allowPaidModelでのみqwen/qwen3.7-flash(alibaba/thinking off)とmaxCostUsd上限が動作する', async () => {
  // Default mode still rejects paid models
  assert.throws(
    () =>
      new OpenRouterClient({
        apiKey: 'or-key',
        model: 'qwen/qwen3.7-flash',
        rpmLimit: 20,
        rpdLimit: 50,
        clock: { now: () => new Date('2026-12-16T00:00:00Z') },
      }),
    /free model/i,
  );

  let capturedBody: Record<string, unknown> = {};
  let calls = 0;
  const client = new OpenRouterClient({
    apiKey: 'or-key',
    model: 'qwen/qwen3.7-flash',
    allowPaidModel: true,
    maxCostUsd: 0.001,
    provider: { order: ['alibaba'], allowFallbacks: false },
    reasoning: { enabled: false },
    rpmLimit: 20,
    rpdLimit: 50,
    clock: { now: () => new Date('2026-12-16T00:00:00Z') },
    fetchImpl: async (_u, init) => {
      calls++;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'gen-1',
          model: 'qwen/qwen3.7-flash',
          provider: 'Alibaba',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '<think>hidden</think>2026年の論文では、KVキャッシュを2bit量子化しても精度低下を抑えられると報告されてるよ。',
              },
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 60,
            total_tokens: 1060,
            cost: 0.0012,
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const adapter = new ChatSearchAnswerAdapter(client);
  const r1 = await adapter.compose({
    triggerMode: 'non_mention',
    sanitizedQuestion: 'KVキャッシュ圧縮の最近の研究は？',
    candidate: {
      id: 'c0',
      entity: 'KVキャッシュ圧縮',
      aliases: ['KV cache'],
      exceptionAxes: ['accuracy'],
      topicKey: 'llm:research:kv-cache-compression',
      sourceMessageId: 'm1',
      excerpt: 'KVキャッシュ圧縮',
      domainKind: 'paper',
    },
    focus: 'original_paper',
    evidence: {
      evidenceId: 'ev-1',
      url: 'https://arxiv.org/abs/2608.28911',
      title: 'SemKV',
      kind: 'original',
      excerpt: 'English abstract about 2-bit KV cache quantization.',
      footnotes: ['Evaluated on long-context benchmarks.'],
      publishedDate: '2026-08-28',
      fetchedAt: '2026-12-16T00:00:00.000Z',
      fromFts: false,
      bodyHash: 'abc',
    },
  });

  assert.equal(r1.ok, true);
  assert.equal(calls, 1);
  assert.deepEqual(capturedBody.provider, { order: ['alibaba'], allow_fallbacks: false });
  assert.deepEqual(capturedBody.reasoning, { enabled: false });
  assert.match(TIRAPIKO_TONE_B_SYSTEM_PROMPT, /英語であっても.*日本語/u);
  if (r1.ok) {
    assert.doesNotMatch(r1.value.text, /<think>/);
    assert.match(r1.value.text, /KVキャッシュ/);
  }

  // Second call blocked by maxCostUsd (0.0012 >= 0.001) with zero external calls
  const r2 = await client.complete({ messages: [{ role: 'user', content: 'test' }] });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error, 'budget_exhausted');
  assert.equal(calls, 1);
});
