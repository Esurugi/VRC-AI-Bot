import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSearchQuery, extractTopicsFromText, toIndexedCandidates } from '../../src/core/qa/domain-dictionary.js';
import { acquireVerifiedEvidence } from '../../src/core/qa/evidence-pipeline.js';
import { TIRAPIKO_TONE_B_SYSTEM_PROMPT } from '../../src/platform/llm/chat-search-answer-adapter.js';
import { createPublicKnowledgeTransport } from '../../src/platform/network/public-knowledge-transport.js';
import { PublicEvidenceReader } from '../../src/platform/search/evidence-reader.js';
import { RustXngSearchProvider } from '../../src/platform/search/rustxng-search-provider.js';

test('g6 改善①: 長文HTMLの冒頭共通表に埋もれず末尾のMobile/Quest・Show Avatar・Footnotes見出しセクションを優先抽出する', async () => {
  const longStatsTable = Array.from({ length: 45 }, (_, i) =>
    `<p>General Stat ${i}: Face Tracking Operations limit is 2000 for Excellent on both PC and mobile. Forwarded Parameters limit is 10.</p>`,
  ).join('\n');
  const html = `
    <html>
      <head><title>Performance Ranks | VRChat Creation</title></head>
      <body>
        <article>
          <h1>Performance Ranks</h1>
          <p>The Avatar Performance Ranking System analyzes avatar components.</p>
          <h2>Viewing Detailed Avatar Stats</h2>
          <p>Open Quick Menu and click Show Avatar Stats to inspect details.</p>
          <h2>Avatar Performance Ranking Stats</h2>
          ${longStatsTable}
          <h2>PC Limits</h2>
          <p>On PC, PhysBones Components Poor limit is 32.</p>
          <h3>PC Default Performance Rank Blocking</h3>
          <p>On PC, the default Minimum Displayed Performance Rank level is Very Poor, so Show Avatar displays most avatars without mobile hard caps.</p>
          <h2>Mobile Limits</h2>
          <p>VRChat on Android and Meta Quest has stricter limits than VRChat on PC.</p>
          <h3>Mobile Default Performance Rank Blocking</h3>
          <p>On mobile, the Minimum Displayed Performance Rank is Medium by default, so Poor and Very Poor avatars are hidden.</p>
          <h3>Mobile Avatar Component Limits</h3>
          <p>Some avatar components are limited on mobile avatars: 8 PhysBone components and 64 PhysBones affected transforms. You cannot bypass the limits above by using "Show Avatar".</p>
          <h2>Footnotes</h2>
          <p>Footnote: If the Very Poor value is exceeded on mobile, no matter the current "Show Avatar" state, PhysBones components are disabled.</p>
        </article>
      </body>
    </html>
  `;

  const transport = createPublicKnowledgeTransport({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    dialImpl: async () => ({ status: 200, contentType: 'text/html; charset=utf-8', text: html }),
  });
  const reader = new PublicEvidenceReader(transport);

  // Quest-focused lookup must capture Mobile Avatar Component Limits (not just Face Tracking table)
  const questRes = await reader.read('https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', {
    deadlineMs: 1000,
    expectedKind: 'official',
    requiredAxes: ['Quest', 'mobile', 'Show Avatar', 'component limit', 'PhysBones', 'footnote'],
  });
  assert.equal(questRes.ok, true);
  if (questRes.ok) {
    assert.match(questRes.value.excerpt, /Mobile Avatar Component Limits/);
    assert.match(questRes.value.excerpt, /8 PhysBone components/);
    assert.match(questRes.value.excerpt, /cannot bypass/i);
    assert.ok(questRes.value.footnotes.some((f) => /cannot bypass|8 PhysBone|disabled/i.test(f)));
  }

  // PC-focused lookup must capture PC Default Performance Rank Blocking section and exclude Mobile-only heading sections & footnotes
  const pcRes = await reader.read('https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', {
    deadlineMs: 1000,
    expectedKind: 'official',
    requiredAxes: ['PC', 'Show Avatar', 'Minimum Displayed Performance Rank', 'PhysBones'],
  });
  assert.equal(pcRes.ok, true);
  if (pcRes.ok) {
    assert.match(pcRes.value.excerpt, /PC Default Performance Rank Blocking/);
    assert.match(pcRes.value.excerpt, /Very Poor/);
    assert.doesNotMatch(pcRes.value.excerpt, /Mobile Avatar Component Limits/);
    assert.equal(pcRes.value.footnotes.some((f) => /cannot bypass/i.test(f)), false);
  }
});

test('g6 改善①: llama.cpp検索でtools/quantize/README.mdをllama-quant.cppより優先し、Memory/Q4_K_M表セクションを抽出する', async () => {
  const text = 'この7B、Q4_K_Mなら4GB空いてれば足りるっしょ';
  const candidate = toIndexedCandidates(extractTopicsFromText(text, 'm1'))[0]!;
  const compiled = compileSearchQuery(candidate, 'official_rule', text);

  const readmeUrl = 'https://github.com/ggml-org/llama.cpp/blob/master/tools/quantize/README.md';
  const cppUrl = 'https://github.com/ggml-org/llama.cpp/blob/master/src/llama-quant.cpp';

  const provider = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [
            { url: cppUrl, title: 'llama-quant.cpp', content: 'Q4_K_M source', engine: 'keenable' },
            { url: readmeUrl, title: 'tools/quantize/README.md', content: 'Q4_K_M memory requirements', engine: 'keenable' },
          ],
        }),
        { status: 200 },
      ),
  });

  const searchRes = await provider.search(compiled, { deadlineMs: 1000 });
  assert.equal(searchRes.ok, true);
  if (searchRes.ok) {
    assert.equal(searchRes.value.hits[0]?.url, readmeUrl);
  }

  const filler = '<p>CLI usage example with flags and options for general conversion steps.</p>\n'.repeat(55);
  const readmeHtml = `
    <html>
      <head><title>llama.cpp/tools/quantize/README.md</title></head>
      <body>
        <article>
          <h1>quantize</h1>
          <p>Converts GGUF models to quantized formats.</p>
          <h2>Quantize the GGUF</h2>
          ${filler}
          <h2>Memory/Disk Requirements</h2>
          <p>Models are fully loaded into memory. Example Llama 3.1 8B: Original 32.1 GB, Quantized (Q4_K_M) 4.9 GB.</p>
          <h3>meta-llama/Llama-3.1-8B</h3>
          <p>Quant Type Q4_K_M: 4.8944 bits/weight, size 4.58 GiB. Q6_K: 6.5633 bits/weight, size 6.14 GiB.</p>
        </article>
      </body>
    </html>
  `;
  const transport = createPublicKnowledgeTransport({
    lookup: async () => [{ address: '140.82.121.4', family: 4 }],
    dialImpl: async () => ({ status: 200, contentType: 'text/html; charset=utf-8', text: readmeHtml }),
  });
  const reader = new PublicEvidenceReader(transport);

  const ev = await acquireVerifiedEvidence({
    guildId: 'g1',
    channelId: 'c1',
    candidate,
    focus: 'official_rule',
    compiled,
    ftsMaxAgeMs: 60_000,
    nowMs: () => 1000,
    remainingMs: () => 5000,
    checkFreshness: () => undefined,
    recordExternalCall: () => {},
    recordFtsCall: () => {},
    recordStageLatency: () => {},
    fts: { lookup: async () => [] },
    search: provider,
    reader,
  });

  assert.equal(ev.ok, true);
  if (ev.ok) {
    assert.equal(ev.evidence.url, readmeUrl);
    assert.match(ev.evidence.excerpt, /Memory\/Disk Requirements/);
    assert.match(ev.evidence.excerpt, /4\.8944|4\.9 GB/);
  }
});

test('g6 改善②: docs.vrchat.com/docs/avatar-performance-ranking-systemをcreators.vrchat.com/common-components/physbones/より優先する', async () => {
  const pbText = 'QuestでVery PoorってShow Avatar押せばPBも戻るんだっけ';
  const cand = toIndexedCandidates(extractTopicsFromText(pbText, 'm1'))[0]!;
  const compiled = compileSearchQuery(cand, 'official_rule', pbText);

  const docsRankUrl = 'https://docs.vrchat.com/docs/avatar-performance-ranking-system';
  const creatorsPbUrl = 'https://creators.vrchat.com/common-components/physbones/';
  const spoofUrl = 'https://evil-docs.vrchat.com/docs/avatar-performance-ranking-system';

  const provider = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [
            { url: spoofUrl, title: 'Spoof Performance Ranks', content: 'Quest PhysBones', engine: 'naver' },
            { url: creatorsPbUrl, title: 'PhysBones | VRChat Creation', content: 'PhysBones component settings', engine: 'fynd' },
            { url: docsRankUrl, title: 'Performance Ranks | VRChat Creation', content: 'Quest mobile limits', engine: 'keenable' },
          ],
        }),
        { status: 200 },
      ),
  });

  const res = await provider.search(compiled, { deadlineMs: 1000 });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.value.hits[0]?.url, docsRankUrl);
    assert.notEqual(res.value.hits[0]?.url, spoofUrl);
  }
});

test('g6 改善③: ティラピコ口調Bシステムプロンプトに会話調見本とです/ます回避ルールを含む', () => {
  assert.match(TIRAPIKO_TONE_B_SYSTEM_PROMPT, /だよ|みたい|かも/u);
  assert.match(TIRAPIKO_TONE_B_SYSTEM_PROMPT, /です.*ます.*避け|丁寧語.*避け|使わない/u);
  assert.match(TIRAPIKO_TONE_B_SYSTEM_PROMPT, /見本/u);
});
