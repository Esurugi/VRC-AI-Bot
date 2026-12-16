// src/platform/search/rustxng-search-provider.ts
// MVP SearchProvider adapter for RustXNG (SearXNG-compatible /search?format=json)

import type {
  CompiledSearchQuery,
  SearchErrorCode,
  SearchHit,
  SearchProvider,
  SearchResponse,
} from '../../ports/chat-search.js';
import { Result } from '../../shared/types.js';
import { matchesHost, validateRustXngEndpoint } from '../../shared/url-validation.js';

export { validateRustXngEndpoint };

export interface RustXngSearchProviderConfig {
  readonly endpoint: string;
  readonly language?: string;
  readonly engines?: readonly string[];
  readonly strict?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}

interface SearxngJsonResponse {
  readonly query?: string;
  readonly results?: ReadonlyArray<{
    readonly url?: unknown;
    readonly title?: unknown;
    readonly content?: unknown;
    readonly engine?: unknown;
    readonly engines?: readonly unknown[];
  }>;
  readonly unresponsive_engines?: readonly unknown[];
}

function isSafeHttpsResultUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && !/[\s<>]/u.test(raw);
  } catch {
    return false;
  }
}

interface SiteHint {
  readonly host: string;
  readonly path: string;
}

function extractSiteHints(rawQuery: string): { readonly cleanQuery: string; readonly sites: readonly SiteHint[] } {
  const sites: SiteHint[] = [];
  const cleanQuery = rawQuery
    .replace(/\bsite:([a-z0-9.-]+(?:\/[^\s]*)?)/giu, (_m, target: string) => {
      try {
        const url = new URL(`https://${target}`);
        sites.push({ host: url.hostname, path: url.pathname.replace(/\/+$/u, '').toLowerCase() });
      } catch {
        // Invalid hints never contribute to ranking.
      }
      return '';
    })
    .replace(/\s+/gu, ' ')
    .trim();
  return { cleanQuery, sites };
}

function matchesSite(url: URL, site: SiteHint): boolean {
  if (url.hostname !== site.host) return false;
  const path = url.pathname.toLowerCase();
  return !site.path || path === site.path || path.startsWith(`${site.path}/`);
}

function extractTopicAnchorTokens(compiled: CompiledSearchQuery): string[] {
  const raw = [compiled.entity, compiled.version ?? '', compiled.platform ?? ''].join(' ');
  const tokens = raw
    .toLowerCase()
    .split(/[\s/()[\]:,、。]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !['the', 'and', 'for', 'rules', 'limits', 'show', 'avatar'].includes(t));
  return [...new Set(tokens)];
}

function isRelevantHit(
  hit: SearchHit,
  sites: readonly SiteHint[],
  anchorTokens: readonly string[],
  topicKey: string,
): boolean {
  try {
    const url = new URL(hit.url);
    const host = url.hostname;
    const haystack = `${hit.url} ${hit.title} ${hit.snippet}`.toLowerCase();
    if (topicKey === 'llamacpp:quantization:q4_k_m') {
      return matchesSite(url, { host: 'github.com', path: '/ggml-org/llama.cpp' });
    }
    if (topicKey === 'llm:research:kv-cache-compression') {
      return host === 'arxiv.org' && /^\/(abs|html)\//u.test(url.pathname)
        && /\bkv[\s-]*cache\b|key[\s-]*value[\s-]*cache/u.test(haystack)
        && /quantiz|quantis|compress|low[\s-]*bit/u.test(haystack);
    }
    if (topicKey === 'vrchat:economy:ai-tag-disclosure') {
      return sites.some(site => matchesSite(url, site)) && /\bai[\s-]+(?:content|usage)[\s-]+disclos/u.test(haystack);
    }
    if (sites.some(site => matchesSite(url, site))) return true;
    if (matchesHost(host, 'developer.mozilla.org') && !sites.some(site => site.host === 'developer.mozilla.org')) {
      return anchorTokens.some((tok) => tok.length >= 4 && haystack.includes(tok));
    }
    if (anchorTokens.length === 0) return true;
    return anchorTokens.some((tok) => haystack.includes(tok));
  } catch {
    return false;
  }
}

function rankSearchHit(hit: SearchHit, sites: readonly SiteHint[], topicKey: string): number {
  let score = 0;
  try {
    const url = new URL(hit.url);
    const host = url.hostname;
    if (sites.some(site => matchesSite(url, site))) score += 100;
    if (topicKey === 'llamacpp:quantization:q4_k_m' && /\/blob\/[^/]+\/tools\/quantize\/README\.md$/u.test(url.pathname)) score += 240;
    if (topicKey === 'llamacpp:quantization:q4_k_m' && /\/blob\/[^/]+\/src\/llama-quant\.cpp$/u.test(url.pathname)) score += 200;
    const isOfficialVrchatHost =
      matchesHost(host, 'creators.vrchat.com') ||
      matchesHost(host, 'docs.vrchat.com') ||
      matchesHost(host, 'help.vrchat.com');
    if (topicKey.startsWith('vrchat:avatar-performance:physbones-show-avatar') && isOfficialVrchatHost) {
      const p = url.pathname.toLowerCase();
      if (p.includes('avatar-performance-ranking-system')) {
        score += 220 + (matchesHost(host, 'creators.vrchat.com') ? 20 : 0);
      } else if (p.includes('quest-content-limitations')) {
        score += 140;
      }
    }
    if (topicKey === 'vrchat:economy:ai-tag-disclosure' && isOfficialVrchatHost) {
      const p = url.pathname.toLowerCase();
      if (/ai-(?:content|usage)-disclosure/.test(p)) score += 220;
    }
    if (topicKey === 'llm:research:kv-cache-compression' && url.pathname.startsWith('/abs/')) score += 20;
    if (
      isOfficialVrchatHost ||
      matchesHost(host, 'arxiv.org') ||
      matchesHost(host, 'github.com')
    ) {
      score += 40;
    }
    if (matchesHost(host, 'developer.mozilla.org') && !sites.some(site => site.host === 'developer.mozilla.org')) {
      score -= 50;
    }
  } catch {
    return -100;
  }
  return score;
}

export class RustXngSearchProvider implements SearchProvider {
  private readonly endpoint: string;
  private readonly language: string;
  private readonly engines: readonly string[];
  private readonly strict: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(config: RustXngSearchProviderConfig) {
    const valid = validateRustXngEndpoint(config.endpoint);
    if (!valid.ok) throw new Error(valid.error);
    const engines = (config.engines ?? []).map((e) => e.trim()).filter(Boolean);
    if (engines.some((e) => /google/i.test(e))) {
      throw new Error('Google search engines are prohibited in RustXngSearchProvider');
    }
    this.endpoint = valid.value;
    this.language = config.language?.trim() || 'all';
    this.engines = engines;
    this.strict = config.strict ?? true;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  async search(
    compiled: CompiledSearchQuery,
    options: { readonly deadlineMs: number; readonly maxResults?: number },
  ): Promise<Result<SearchResponse, SearchErrorCode>> {
    const startedAt = this.nowMs();
    const rawQ = compiled.query.trim();
    if (!rawQ) return Result.err('empty_results');
    const { cleanQuery, sites } = extractSiteHints(rawQ);
    if (!cleanQuery) return Result.err('empty_results');

    const params = new URLSearchParams({
      q: cleanQuery,
      format: 'json',
      language: this.language,
    });
    if (this.engines.length > 0) {
      params.set('engines', this.engines.join(','));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, options.deadlineMs));

    try {
      const url = `${this.endpoint}/search?${params.toString()}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'VRC-AI-Bot-Search/2.0',
        },
        signal: controller.signal,
      });

      const latencyMs = Math.max(0, this.nowMs() - startedAt);
      if (res.status === 429) return Result.err('rate_limited_429');
      if (!res.ok) return Result.err('transport_error');

      let body: SearxngJsonResponse;
      try {
        body = (await res.json()) as SearxngJsonResponse;
      } catch {
        return Result.err('invalid_response');
      }

      if (!body || typeof body !== 'object' || !Array.isArray(body.results)) {
        return Result.err('invalid_response');
      }

      const maxResults = options.maxResults ?? 5;
      const seen = new Set<string>();
      const collected: SearchHit[] = [];

      for (const item of body.results) {
        if (!item || !isSafeHttpsResultUrl(item.url)) continue;
        if (seen.has(item.url)) continue;
        seen.add(item.url);

        const title = typeof item.title === 'string' ? item.title.trim() : '';
        const snippet = typeof item.content === 'string' ? item.content.trim() : '';
        const engine =
          typeof item.engine === 'string'
            ? item.engine
            : Array.isArray(item.engines) && typeof item.engines[0] === 'string'
              ? item.engines[0]
              : undefined;

        collected.push({
          url: item.url,
          title: title || item.url,
          snippet,
          ...(engine ? { engine } : {}),
        });
      }

      const anchorTokens = extractTopicAnchorTokens(compiled);
      const hits = collected
        .filter((h) => isRelevantHit(h, sites, anchorTokens, compiled.topicKey))
        .sort((a, b) => rankSearchHit(b, sites, compiled.topicKey) - rankSearchHit(a, sites, compiled.topicKey))
        .slice(0, maxResults);

      if (hits.length === 0) {
        const hasUnresponsive =
          Array.isArray(body.unresponsive_engines) && body.unresponsive_engines.length > 0;
        if (this.strict && hasUnresponsive) {
          return Result.err('unresponsive_engines');
        }
        return Result.err('empty_results');
      }

      return Result.ok({
        hits,
        provider: 'rustxng',
        strictVerified: this.strict,
        latencyMs,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return Result.err('timeout');
      }
      return Result.err('transport_error');
    } finally {
      clearTimeout(timer);
    }
  }
}
