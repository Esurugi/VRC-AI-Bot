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
  /(?:footnote|note:|limit|maximum|max\s+\d|however|except|cannot\s+bypass|disabled|override|mixed\s+quantization|bits\/weight|memory|kv\s*cache|vram|filter|disclosure|benchmark|条件|上限|ただし|例外|脚注|無効|区別|制限)/i;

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

function tokenizeAxes(requiredAxes: readonly string[]): {
  readonly phrases: readonly string[];
  readonly words: readonly string[];
  readonly excludeHeadingRe?: RegExp;
} {
  const phrases = [...new Set(requiredAxes.map((a) => a.trim().toLowerCase()).filter((a) => a.length >= 2))];
  const words = [
    ...new Set(
      phrases
        .flatMap((p) => p.split(/[\s/_-]+/u))
        .map((w) => w.trim())
        .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'that', 'this', 'other'].includes(w)),
    ),
  ];
  const hasPc = phrases.some((p) => p === 'pc' || /\bpc\b/u.test(p));
  const hasMobile = phrases.some((p) => /\b(?:mobile|quest|android)\b/u.test(p));
  const excludeHeadingRe =
    hasPc && !hasMobile
      ? /\b(?:mobile|quest|android)\b/iu
      : hasMobile && !hasPc
        ? /\bpc\b/iu
        : undefined;
  return { phrases, words, ...(excludeHeadingRe ? { excludeHeadingRe } : {}) };
}

export function extractConditionFootnotes(
  body: string,
  requiredAxes: readonly string[] = [],
): string[] {
  const { phrases, words, excludeHeadingRe } = tokenizeAxes(requiredAxes);
  const filteredBody = excludeHeadingRe
    ? splitIntoSections(body)
        .filter((sec) => !(sec.heading && excludeHeadingRe.test(sec.heading)))
        .map((sec) => sec.text)
        .join('\n')
    : body;
  const sentences = filteredBody
    .split(/(?<=[。.!?])\s+|\n+/u)
    .map((s) => s.replace(/^#{1,4}\s+/u, '').trim())
    .filter((s) => s.length >= 12);

  const scored: Array<{ text: string; score: number; idx: number }> = [];

  for (let idx = 0; idx < sentences.length; idx++) {
    const s = sentences[idx]!;
    const lower = s.toLowerCase();
    let distinctPhrases = 0;
    for (const axis of phrases) {
      if (lower.includes(axis)) distinctPhrases++;
    }
    let distinctWords = 0;
    for (const w of words) {
      if (lower.includes(w)) distinctWords++;
    }
    const condHit = CONDITION_SENTENCE_RE.test(s);
    if (distinctPhrases === 0 && distinctWords === 0 && !condHit) continue;
    const crossPlatformPenalty = excludeHeadingRe && excludeHeadingRe.test(s) ? 35 : 0;
    const score =
      distinctPhrases * 20 +
      Math.min(distinctWords, 4) * 6 +
      (condHit ? 10 : 0) +
      (/cannot bypass|hard limit|footnote|disabled|bits\/weight|quantized size|default minimum displayed|search/i.test(s) ? 15 : 0) -
      crossPlatformPenalty;
    if (score > 0) scored.push({ text: s.slice(0, 240).replace(/[\uD800-\uDBFF]$/u, ''), score, idx });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, 4)
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.text);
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

interface TextSection {
  readonly heading: string;
  readonly text: string;
  readonly index: number;
}

function splitIntoSections(body: string): TextSection[] {
  const lines = body.split('\n');
  const sections: TextSection[] = [];
  let heading = '';
  let buf: string[] = [];
  let hasHeadings = false;

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) sections.push({ heading, text, index: sections.length });
    buf = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,4}\s+\S/u.test(line)) {
      hasHeadings = true;
      flush();
      heading = line;
      buf.push(line);
    } else {
      buf.push(line);
    }
  }
  flush();

  if (hasHeadings && sections.length >= 2) return sections;

  // Fallback for heading-less plain text / source code: chunk into fixed windows
  const chunks: TextSection[] = [];
  const step = 650;
  for (let pos = 0; pos < body.length; pos += step) {
    const slice = body.slice(pos, pos + 800).trim();
    if (slice) chunks.push({ heading: '', text: slice, index: chunks.length });
  }
  return chunks;
}

function trimSectionForAxes(text: string, lowerAxes: readonly string[], maxSectionChars: number): string {
  if (text.length <= maxSectionChars) return text;
  const lines = text.split('\n');
  const headingLine = lines[0] && /^#{1,4}\s+/u.test(lines[0]) ? lines[0] : '';
  const body = headingLine ? lines.slice(1).join('\n') : text;
  const lower = body.toLowerCase();
  let bestPos = 0;
  let bestHits = -1;
  const win = Math.max(200, maxSectionChars - headingLine.length - 10);
  for (let pos = 0; pos < body.length; pos += 180) {
    const seg = lower.slice(pos, pos + win);
    let hits = 0;
    for (const axis of lowerAxes) {
      if (seg.includes(axis)) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestPos = pos;
    }
  }
  const snippet = body.slice(bestPos, bestPos + win).trim();
  return headingLine ? `${headingLine}\n${snippet}` : snippet;
}

export function buildRelevantExcerpt(
  body: string,
  requiredAxes: readonly string[] = [],
  maxChars = 2400,
): string {
  const trimmed = body.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const { phrases: lowerAxes, words: axisWords, excludeHeadingRe } = tokenizeAxes(requiredAxes);
  const sections = splitIntoSections(trimmed);
  if (sections.length <= 1) return trimmed.slice(0, maxChars);

  const scored = sections.map((sec) => {
    const lowerText = sec.text.toLowerCase();
    const lowerHeading = sec.heading.toLowerCase();
    let distinctTextAxes = 0;
    let distinctHeadingAxes = 0;
    for (const axis of lowerAxes) {
      if (lowerText.includes(axis)) distinctTextAxes++;
      if (lowerHeading && lowerHeading.includes(axis)) distinctHeadingAxes++;
    }
    let distinctWordHits = 0;
    for (const w of axisWords) {
      if (lowerText.includes(w)) distinctWordHits++;
    }
    const condMatches = (sec.text.match(new RegExp(CONDITION_SENTENCE_RE.source, 'gi')) ?? []).length;
    const hardRuleBonus = /cannot bypass|hard limit|footnote|disabled|quantized size|bits\/weight|default minimum displayed|tag list|filter/i.test(sec.text)
      ? 22
      : 0;
    // Penalize giant boilerplate tables/lists slightly so concise rule sections win
    const lengthPenalty = sec.text.length > 2200 ? 12 : 0;
    const oppositePlatformHeading = Boolean(excludeHeadingRe && sec.heading && excludeHeadingRe.test(sec.heading));
    const oppositePlatformPenalty = oppositePlatformHeading ? 120 : 0;
    const score =
      distinctTextAxes * 28 +
      distinctHeadingAxes * 34 +
      Math.min(distinctWordHits, 5) * 8 +
      Math.min(condMatches, 4) * 5 +
      hardRuleBonus -
      lengthPenalty -
      oppositePlatformPenalty;
    return { sec, score, oppositePlatformHeading };
  });

  const introBudget = Math.min(260, Math.floor(maxChars * 0.12));
  const introText = sections[0]!.text.slice(0, introBudget).trim();
  const picked: Array<{ index: number; text: string }> = [{ index: -1, text: introText }];
  let used = introText.length;

  const maxPerSection = Math.min(820, Math.floor((maxChars - introBudget) * 0.42));
  const ranked = [...scored]
    .filter((item) => !item.oppositePlatformHeading && item.score > 0)
    .sort((a, b) => b.score - a.score || a.sec.index - b.sec.index);
  // Fill remaining budget with unpicked neutral sections when document is moderately short
  const fallbackNeutral = scored.filter((item) => !item.oppositePlatformHeading && item.score <= 0 && item.sec.index > 0);
  const orderedCandidates = [...ranked, ...fallbackNeutral];

  for (const item of orderedCandidates) {
    if (item.sec.index === 0 && item.sec.text.length <= introBudget) continue;
    const chunk = trimSectionForAxes(item.sec.text, lowerAxes, maxPerSection).trim();
    if (!chunk) continue;
    const sepLen = 5; // "\n...\n"
    if (used + sepLen + chunk.length > maxChars) {
      const remain = maxChars - used - sepLen;
      if (remain >= 160) {
        picked.push({ index: item.sec.index, text: chunk.slice(0, remain).trim() });
        used += sepLen + remain;
      }
      if (maxChars - used < 160) break;
      continue;
    }
    picked.push({ index: item.sec.index, text: chunk });
    used += sepLen + chunk.length;
  }

  if (picked.length === 1) return trimmed.slice(0, maxChars);
  return picked
    .sort((a, b) => a.index - b.index)
    .map((p) => p.text)
    .join('\n...\n')
    .slice(0, maxChars);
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
