// src/platform/search/evidence-reader.ts
// SSRF-protected primary evidence reader wrapping PublicKnowledgeTransport with strict host checks & per-call timeout

import { createHash } from 'node:crypto';
import type {
  EvidenceErrorCode,
  EvidenceReaderPort,
  VerifiedEvidence,
} from '../../ports/chat-search.js';
import { Result } from '../../shared/types.js';
import { matchesHost } from '../../shared/url-validation.js';
import type { PublicKnowledgeTransport } from '../network/public-knowledge-transport.js';

const CONDITION_SENTENCE_RE =
  /(?:footnote|note:|limit|maximum|max\s+\d|however|except|disabled|override|mixed\s+quantization|kv\s*cache|vram|filter|disclosure|benchmark|条件|上限|ただし|例外|脚注|無効|区別|制限)/i;

const DATE_RE = /\b(20\d{2}-\d{2}(?:-\d{2})?)\b/;

const OFFICIAL_HOSTS = ['creators.vrchat.com', 'docs.vrchat.com', 'help.vrchat.com'] as const;
const ORIGINAL_HOSTS = ['arxiv.org', 'github.com', 'raw.githubusercontent.com'] as const;

function cleanUrl(raw: string, base?: string): string | undefined {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.href.length > 2048) {
      return undefined;
    }
    u.hash = '';
    return u.href;
  } catch {
    return undefined;
  }
}

export function extractConditionFootnotes(
  body: string,
  requiredAxes: readonly string[] = [],
): string[] {
  const sentences = body
    .split(/(?<=[。.!?\n])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);

  const matched: string[] = [];
  const lowerAxes = requiredAxes.map((a) => a.toLowerCase());

  for (const s of sentences) {
    const lower = s.toLowerCase();
    const axisHit = lowerAxes.some((a) => a.length >= 2 && lower.includes(a));
    if (axisHit || CONDITION_SENTENCE_RE.test(s)) {
      matched.push(s.slice(0, 240));
      if (matched.length >= 4) break;
    }
  }
  return matched;
}

/**
 * Classifies source authority strictly from the verified URL hostname.
 * Unknown hosts ALWAYS default to 'practice' (never promoted to 'official').
 */
export function classifySourceKind(url: string): 'official' | 'original' | 'practice' {
  try {
    const host = new URL(url).hostname;
    if (OFFICIAL_HOSTS.some((d) => matchesHost(host, d))) return 'official';
    if (ORIGINAL_HOSTS.some((d) => matchesHost(host, d))) return 'original';
    return 'practice';
  } catch {
    return 'practice';
  }
}

export function buildRelevantExcerpt(
  body: string,
  requiredAxes: readonly string[] = [],
  maxChars = 2400,
): string {
  const trimmed = body.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const headBudget = Math.min(600, Math.floor(maxChars * 0.25));
  const parts: string[] = [trimmed.slice(0, headBudget).trim()];
  let used = parts[0]!.length;

  const lower = trimmed.toLowerCase();
  const spans: Array<{ start: number; end: number }> = [];
  const addWindow = (idx: number, before = 140, after = 420) => {
    const start = Math.max(headBudget, idx - before);
    const end = Math.min(trimmed.length, idx + after);
    if (end <= start) return;
    if (spans.some((s) => start <= s.end && end >= s.start)) return;
    spans.push({ start, end });
  };

  for (const axis of requiredAxes) {
    const needle = axis.trim().toLowerCase();
    if (needle.length < 2) continue;
    let from = headBudget;
    let hits = 0;
    while (hits < 2) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      addWindow(idx);
      from = idx + needle.length + 200;
      hits++;
    }
  }

  for (const m of trimmed.slice(headBudget).matchAll(new RegExp(CONDITION_SENTENCE_RE.source, 'gi'))) {
    if (spans.length >= 6) break;
    if (m.index !== undefined) addWindow(headBudget + m.index, 120, 340);
  }

  spans.sort((a, b) => a.start - b.start);
  for (const span of spans) {
    const chunk = trimmed.slice(span.start, span.end).trim();
    if (!chunk) continue;
    const sep = used > 0 ? '\n...\n' : '';
    if (used + sep.length + chunk.length > maxChars) {
      const remain = maxChars - used - sep.length;
      if (remain > 80) parts.push(chunk.slice(0, remain).trim());
      break;
    }
    parts.push(chunk);
    used += sep.length + chunk.length;
  }

  if (parts.length === 1) return trimmed.slice(0, maxChars);
  return parts.join('\n...\n').slice(0, maxChars);
}

export class PublicEvidenceReader implements EvidenceReaderPort {
  constructor(private readonly transport: PublicKnowledgeTransport) {}

  async read(
    rawUrl: string,
    options: {
      readonly deadlineMs: number;
      readonly requiredAxes?: readonly string[];
      readonly expectedKind?: 'official' | 'original' | 'practice';
    },
  ): Promise<Result<VerifiedEvidence, EvidenceErrorCode>> {
    let url = cleanUrl(rawUrl);
    if (!url) return Result.err('ssrf_blocked');

    const seen = new Set<string>();
    const deadlineAt = Date.now() + Math.max(100, options.deadlineMs);

    for (let hop = 0; hop <= 3; hop++) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 20) return Result.err('timeout');
      if (seen.has(url)) return Result.err('fetch_failed');
      seen.add(url);

      const targetVerdict = await this.transport.inspect(url, 'target');
      if (targetVerdict !== 'allow') return Result.err('ssrf_blocked');
      const connectVerdict = await this.transport.inspect(url, 'connect');
      if (connectVerdict !== 'allow') return Result.err('ssrf_blocked');

      const fetchRemaining = deadlineAt - Date.now();
      if (fetchRemaining <= 20) return Result.err('timeout');

      const page = await this.transport.fetch(url, { timeoutMs: fetchRemaining });
      if (page.kind === 'redirect') {
        url = cleanUrl(page.next, url);
        if (!url) return Result.err('ssrf_blocked');
        continue;
      }
      if (page.kind === 'snippet') {
        return Result.err('snippet_only');
      }
      if (page.kind === 'failed' || !page.body.trim()) {
        return Result.err('fetch_failed');
      }

      const bodyHash = createHash('sha256').update(page.body, 'utf8').digest('hex');
      const evidenceId = `ev-${bodyHash.slice(0, 8)}`;
      const footnotes = extractConditionFootnotes(page.body, options.requiredAxes);
      const publishedDate = page.body.match(DATE_RE)?.[1];
      const kind = classifySourceKind(url);
      if (options.expectedKind && options.expectedKind !== 'practice' && kind !== options.expectedKind) {
        return Result.err('unexpected_source_kind');
      }

      return Result.ok({
        evidenceId,
        url,
        title: page.title.slice(0, 200),
        kind,
        excerpt: buildRelevantExcerpt(page.body, options.requiredAxes, 2400),
        footnotes,
        ...(publishedDate ? { publishedDate } : {}),
        fetchedAt: page.fetchedAt,
        fromFts: false,
        bodyHash,
      });
    }

    return Result.err('fetch_failed');
  }
}
