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

function extractSiteHints(rawQuery: string): { readonly cleanQuery: string; readonly preferredHosts: readonly string[] } {
  const preferredHosts: string[] = [];
  const cleanQuery = rawQuery
    .replace(/\bsite:([a-z0-9.-]+(?:\/[^\s]*)?)/giu, (_m, target: string) => {
      const host = target.split('/')[0]?.toLowerCase();
      if (host) preferredHosts.push(host);
      return '';
    })
    .replace(/\s+/gu, ' ')
    .trim();
  return { cleanQuery: cleanQuery || rawQuery.trim(), preferredHosts };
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
  preferredHosts: readonly string[],
  anchorTokens: readonly string[],
): boolean {
  try {
    const host = new URL(hit.url).hostname;
    if (preferredHosts.some((p) => matchesHost(host, p))) return true;
    const haystack = `${hit.url} ${hit.title} ${hit.snippet}`.toLowerCase();
    if (matchesHost(host, 'developer.mozilla.org') && !preferredHosts.some((p) => matchesHost('developer.mozilla.org', p))) {
      return anchorTokens.some((tok) => tok.length >= 4 && haystack.includes(tok));
    }
    if (anchorTokens.length === 0) return true;
    return anchorTokens.some((tok) => haystack.includes(tok));
  } catch {
    return false;
  }
}

function rankSearchHit(hit: SearchHit, preferredHosts: readonly string[]): number {
  let score = 0;
  try {
    const host = new URL(hit.url).hostname;
    if (preferredHosts.some((p) => matchesHost(host, p))) score += 100;
    if (
      matchesHost(host, 'creators.vrchat.com') ||
      matchesHost(host, 'arxiv.org') ||
      matchesHost(host, 'github.com')
    ) {
      score += 40;
    }
    if (matchesHost(host, 'developer.mozilla.org') && !preferredHosts.some((p) => matchesHost('developer.mozilla.org', p))) {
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
    this.endpoint = valid.value;
    this.language = config.language?.trim() || 'all';
    this.engines = config.engines ?? [];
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
    const { cleanQuery, preferredHosts } = extractSiteHints(rawQ);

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
        .filter((h) => isRelevantHit(h, preferredHosts, anchorTokens))
        .sort((a, b) => rankSearchHit(b, preferredHosts) - rankSearchHit(a, preferredHosts))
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
