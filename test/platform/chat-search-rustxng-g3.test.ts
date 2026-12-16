import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSearchQuery, extractTopicsFromText, toIndexedCandidates } from '../../src/core/qa/domain-dictionary.js';
import { acquireVerifiedEvidence } from '../../src/core/qa/evidence-pipeline.js';
import { RustXngSearchProvider } from '../../src/platform/search/rustxng-search-provider.js';
import { PublicEvidenceReader } from '../../src/platform/search/evidence-reader.js';

const source = 'https://github.com/ggml-org/llama.cpp/blob/master/src/llama-quant.cpp';
const unrelated = [
  'https://github.com/somebody/llama.cpp/blob/master/src/llama-quant.cpp',
  'https://github.com/ggml-org/llama.cpp-fork/blob/master/src/llama-quant.cpp',
  'https://github.com.example.org/ggml-org/llama.cpp/blob/master/src/llama-quant.cpp',
  'https://github.com/other/package?next=/ggml-org/llama.cpp',
];

function provider(urls: string[], requests: string[]) {
  return new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async url => {
      requests.push(String(url));
      return new Response(JSON.stringify({
        results: urls.map(url => ({ url, title: 'llama.cpp Q4_K_M', content: 'Mixed quantization Q6_K' })),
      }));
    },
  });
}

function quantization() {
  const text = 'llama.cppのQ4_K_Mって全部4bit？';
  const candidate = toIndexedCandidates(extractTopicsFromText(text, 'turn'))[0]!;
  return { candidate, compiled: compileSearchQuery(candidate, 'exception', text) };
}

test('RustXNG: similar repository names, lookalike hosts and query strings cannot satisfy the repository scope', async () => {
  const requests: string[] = [];
  const result = await provider(unrelated, requests).search(quantization().compiled, { deadlineMs: 500 });
  assert.equal(requests.length, 1);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, 'empty_results');
});

test('RustXNG: the primary source file wins before the single page-read slot is consumed', async () => {
  const requests: string[] = [];
  const reads: string[] = [];
  const calls: string[] = [];
  const result = await acquireVerifiedEvidence({
    ...quantization(),
    guildId: 'guild', channelId: 'channel', focus: 'exception', ftsMaxAgeMs: 60_000,
    nowMs: () => 1000, remainingMs: () => 5000, checkFreshness: () => undefined,
    recordExternalCall: kind => { calls.push(kind); },
    recordFtsCall: () => { calls.push('FTS'); }, recordStageLatency: () => {},
    fts: { lookup: async () => [] },
    search: provider([...unrelated, 'https://github.com/ggml-org/llama.cpp/issues/11', source], requests),
    reader: {
      read: async url => {
        reads.push(url);
        return { ok: true, value: {
          url, kind: 'original', evidenceId: 'ev-source', title: 'llama-quant.cpp',
          excerpt: 'Q4_K_M mixed quantization', footnotes: ['Q6_K for some weights'],
          fetchedAt: new Date(1000).toISOString(), fromFts: false, bodyHash: 'test',
        } };
      },
    },
  });
  assert.equal(requests.length, 1);
  const query = new URL(requests[0]!).searchParams.get('q') ?? '';
  assert.match(query, /Q4_K_M/);
  assert.match(query, /llama\.cpp/);
  assert.doesNotMatch(query, /site:/i);
  assert.deepEqual(calls, ['FTS', 'W', 'R']);
  assert.deepEqual(reads, [source]);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.evidence.url, source);
});

test('RustXNG: a Japanese KV-cache topic matches English abstracts but not unrelated arXiv papers', async () => {
  const text = 'KVキャッシュ圧縮で精度は落ちる？';
  const candidate = toIndexedCandidates(extractTopicsFromText(text, 'turn'))[0]!;
  const compiled = compileSearchQuery(candidate, 'original_paper', text);
  const relevant = 'https://arxiv.org/abs/2601.01234';
  const search = new RustXngSearchProvider({
    endpoint: 'http://127.0.0.1:8888',
    fetchImpl: async () => new Response(JSON.stringify({ results: [
      { url: 'https://arxiv.org/abs/2501.01234', title: 'Image compression and quality evaluation' },
      { url: relevant, title: 'KV cache quantization in transformers', content: 'Accuracy benchmarks' },
    ] })),
  });
  const result = await search.search(compiled, { deadlineMs: 500, maxResults: 1 });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.hits[0]?.url, relevant);
});

test('Evidence reader: HTTPS redirect to a practice source cannot satisfy an official-only read', async () => {
  const official = 'https://creators.vrchat.com/economy/ai-content-disclosure/';
  const practice = 'https://example.org/ai-content-disclosure';
  const checks: string[] = [];
  const reader = new PublicEvidenceReader({
    inspect: async (url, stage) => {
      checks.push(`${stage} ${url}`);
      return 'allow';
    },
    fetch: async url => url === official
      ? { kind: 'redirect', next: practice }
      : { kind: 'body', body: 'An opinion on AI content disclosure.', title: 'Third-party opinion', fetchedAt: new Date(1000).toISOString() },
  });
  const result = await reader.read(official, { deadlineMs: 500, expectedKind: 'official' });
  assert.deepEqual(checks, [
    `target ${official}`, `connect ${official}`, `target ${practice}`, `connect ${practice}`,
  ]);
  assert.deepEqual(result, { ok: false, error: 'unexpected_source_kind' });
});
