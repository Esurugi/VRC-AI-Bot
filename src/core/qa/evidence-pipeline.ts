// src/core/qa/evidence-pipeline.ts
// Visible FTS -> SearchProvider (max 1) -> EvidenceReader (max 1) pipeline (zero external deps)

import type {
  CompiledSearchQuery,
  DecisionFocus,
  EvidenceReaderPort,
  SearchHit,
  SearchProvider,
  TopicCandidate,
  VerifiedEvidence,
  VisibleFtsPort,
  VisibleFtsHit,
} from '../../ports/chat-search.js';
import { matchesHost } from '../../shared/url-validation.js';
import { extractPublishedDate, isSafeHttpsUrl } from './chat-search-reservations.js';

const OFFICIAL_DOMAINS = ['creators.vrchat.com', 'docs.vrchat.com', 'help.vrchat.com'] as const;
const ORIGINAL_DOMAINS = ['arxiv.org', 'github.com', 'raw.githubusercontent.com'] as const;

function matchesExpectedSourceKind(url: string, expectedKind: 'official' | 'original' | 'practice'): boolean {
  if (expectedKind === 'practice') return true;
  if (!isSafeHttpsUrl(url)) return false;
  const host = new URL(url).hostname;
  const allowlist = expectedKind === 'official' ? OFFICIAL_DOMAINS : ORIGINAL_DOMAINS;
  return allowlist.some((d) => matchesHost(host, d));
}

export function selectPreferredSearchHit(
  hits: readonly SearchHit[],
  expectedKind: 'official' | 'original' | 'practice',
): SearchHit | undefined {
  const safeHits = hits.filter((h) => isSafeHttpsUrl(h.url));
  if (safeHits.length === 0) return undefined;
  if (expectedKind !== 'practice') {
    const preferred = safeHits.find((h) => matchesExpectedSourceKind(h.url, expectedKind));
    if (preferred) return preferred;
  }
  return safeHits[0];
}

export interface EvidenceLookupParams {
  readonly questionPlatform?: string;
  readonly saved?: VisibleFtsHit;
  readonly guildId: string;
  readonly channelId: string;
  readonly candidate: TopicCandidate;
  readonly focus: DecisionFocus;
  readonly compiled: CompiledSearchQuery;
  readonly ftsMaxAgeMs: number;
  readonly searchTimeoutMs?: number;
  readonly readTimeoutMs?: number;
  readonly nowMs: () => number;
  readonly remainingMs: () => number;
  readonly checkFreshness: (candidate: TopicCandidate) => string | undefined;
  readonly recordExternalCall: (kind: 'W' | 'R') => void;
  readonly recordFtsCall: () => void;
  readonly recordStageLatency: (stage: string, ms: number) => void;
  readonly fts: VisibleFtsPort;
  readonly search: SearchProvider;
  readonly reader: EvidenceReaderPort;
}

export type EvidenceLookupOutcome =
  | { readonly ok: true; readonly evidence: VerifiedEvidence; readonly isCurrent?: (now: number) => boolean }
  | { readonly ok: false; readonly abortSilent: true; readonly reason: string }
  | { readonly ok: false; readonly abortSilent: false; readonly reason: string };

function buildLookupAxes(candidate: TopicCandidate): readonly string[] {
  const base = [...candidate.exceptionAxes];
  const prioritized: string[] = [];
  if (candidate.version) prioritized.push(candidate.version);
  if (candidate.platform === 'PC') {
    prioritized.push('PC', 'PC Limits', 'Minimum Displayed Performance Rank');
  } else if (candidate.platform === 'Quest') {
    prioritized.push('Quest', 'mobile', 'Mobile Avatar Component Limits');
  }
  const filtered = base.filter((axis) => {
    const low = axis.toLowerCase();
    if (candidate.platform === 'PC' && (low === 'mobile' || low === 'quest')) return false;
    if (candidate.platform === 'Quest' && low === 'pc') return false;
    return true;
  });
  return [...new Set([...prioritized, ...filtered])];
}

export async function acquireVerifiedEvidence(
  params: EvidenceLookupParams,
): Promise<EvidenceLookupOutcome> {
  // 1) Same-guild public FTS lookup within freshness TTL & with footnotes
  const tFts = params.nowMs();
  params.recordFtsCall();
  const ftsHits = params.saved ? [params.saved] : await params.fts.lookup({
    guildId: params.guildId,
    channelId: params.channelId,
    query: params.compiled.entity,
    ...(params.questionPlatform ? { platform: params.questionPlatform }
      : params.candidate.platform ? { platform: params.candidate.platform } : {}),
    ...(params.candidate.version ? { version: params.candidate.version } : {}),
    maxAgeMs: params.ftsMaxAgeMs,
    nowMs: params.nowMs(),
  });
  params.recordStageLatency('fts', params.nowMs() - tFts);

  const freshFts = ftsHits.find((h) => {
    const age = params.nowMs() - Date.parse(h.fetchedAt);
    return (
      Number.isFinite(age) &&
      age >= 0 &&
      (age <= params.ftsMaxAgeMs || h.isCurrent?.(params.nowMs())) &&
      isSafeHttpsUrl(h.url) &&
      h.body.trim().length > 0 &&
      h.footnotes.length > 0
    );
  });

  if (freshFts) {
    return {
      ok: true,
      ...(freshFts.isCurrent ? { isCurrent: freshFts.isCurrent } : {}),
      evidence: {
        evidenceId: 'ev-fts-1',
        url: freshFts.url,
        title: freshFts.title,
        kind: freshFts.kind,
        excerpt: freshFts.body.slice(0, 800),
        footnotes: freshFts.footnotes,
        fetchedAt: freshFts.fetchedAt,
        fromFts: true,
        bodyHash: `fts:${freshFts.url}`,
      },
    };
  }

  // A topic identified only by a saved article may never expand into a web query.
  if (params.saved) return { ok: false, abortSilent: true, reason: 'saved_article_unavailable' };

  // 2) Live Search (max 1)
  const beforeSearchFresh = params.checkFreshness(params.candidate);
  if (beforeSearchFresh) return { ok: false, abortSilent: true, reason: beforeSearchFresh };
  if (params.remainingMs() <= 200) return { ok: false, abortSilent: true, reason: 'deadline_exceeded' };

  const tSearch = params.nowMs();
  params.recordExternalCall('W');
  const searchRes = await params.search.search(params.compiled, {
    deadlineMs: Math.min(params.remainingMs(), params.searchTimeoutMs ?? 2500),
    maxResults: 5,
  });
  params.recordStageLatency('search', params.nowMs() - tSearch);

  if (!searchRes.ok || searchRes.value.hits.length === 0) {
    return {
      ok: false,
      abortSilent: false,
      reason: searchRes.ok ? 'search_empty' : `search_${searchRes.error}`,
    };
  }

  // 3) EvidenceReader (max 1 primary page)
  const beforeReadFresh = params.checkFreshness(params.candidate);
  if (beforeReadFresh) return { ok: false, abortSilent: true, reason: beforeReadFresh };
  if (params.remainingMs() <= 200) return { ok: false, abortSilent: true, reason: 'deadline_exceeded' };

  const expectedKind: 'official' | 'original' | 'practice' =
    params.candidate.domainKind === 'official_spec'
      ? 'official'
      : params.candidate.domainKind === 'paper' || params.candidate.domainKind === 'code_release'
        ? 'original'
        : 'practice';
  const candidateHit = selectPreferredSearchHit(searchRes.value.hits, expectedKind);
  if (!candidateHit) return { ok: false, abortSilent: false, reason: 'no_https_candidate' };

  const tRead = params.nowMs();
  params.recordExternalCall('R');
  const readRes = await params.reader.read(candidateHit.url, {
    deadlineMs: Math.min(params.remainingMs(), params.readTimeoutMs ?? 2500),
    requiredAxes: buildLookupAxes(params.candidate),
    expectedKind,
  });
  params.recordStageLatency('read', params.nowMs() - tRead);

  if (!readRes.ok) {
    return { ok: false, abortSilent: false, reason: `read_${readRes.error}` };
  }

  const doc = readRes.value;
  if (!isSafeHttpsUrl(doc.url) || !doc.excerpt.trim()) {
    return { ok: false, abortSilent: false, reason: 'invalid_evidence' };
  }
  if (params.focus === 'exception' && doc.footnotes.length === 0) {
    return { ok: false, abortSilent: false, reason: 'missing_condition' };
  }
  const pubDate = doc.publishedDate ?? extractPublishedDate(doc.excerpt);
  return {
    ok: true,
    evidence: {
      ...doc,
      ...(pubDate ? { publishedDate: pubDate } : {}),
    },
  };
}
